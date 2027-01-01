import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { BULK_DATA_URL, fetchOracleCardData, fetchOracleCards, ORACLE_TAGS_FILE } from '../lib/fetch.mjs';
import { ORACLE_TAG_SOURCE } from '../lib/data.mjs';
import { CEDH_DDB_URL, fetchRefs, PFIRPFEL_URL, REFS_FILE } from '../lib/refs.mjs';
import { DECK_LIST_URL, DECK_URL } from '../lib/forge.mjs';
import { tempDir } from '../test-support/helpers.mjs';

const originalFetch = globalThis.fetch;
const originalForgeHome = process.env.FORGE_HOME;
const ORACLE_URL = 'https://fixture.test/oracle.json';
const TAGS_URL = 'https://fixture.test/oracle-tags.jsonl';
const FORGE_LISTS_FILE = 'forge-lists.json';
const CARDS = [
  {
    oracle_id: '30000000-0000-4000-8000-000000000001',
    name: 'Fixture Captain',
    type_line: 'Legendary Creature — Human',
    legalities: { commander: 'legal' },
    color_identity: ['W'],
  },
];
const TAGS_LINE = `${JSON.stringify({
  id: 'tag-ramp',
  slug: 'mana-producer',
  taggings: [{ oracle_id: CARDS[0].oracle_id }],
})}\n`;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalForgeHome === undefined) delete process.env.FORGE_HOME;
  else process.env.FORGE_HOME = originalForgeHome;
});

function refsTar() {
  const data = Buffer.from('1 Sol Ring\n\n1 Fixture Captain\n', 'utf8');
  const header = Buffer.alloc(512);
  header.write('commander-decks-main/paper/Fixture.txt', 0, 100, 'utf8');
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write('0', 156, 'ascii');
  const padding = (512 - (data.length % 512)) % 512;
  const tar = Buffer.concat([header, data, padding ? Buffer.alloc(padding) : Buffer.alloc(0), Buffer.alloc(1024)]);
  return gzipSync(tar);
}

async function writeForge(forgeDir, { broken = false } = {}) {
  await mkdir(path.join(forgeDir, 'res', 'lists'), { recursive: true });
  await mkdir(path.join(forgeDir, 'res', 'quest', 'commanderprecons'), { recursive: true });
  await writeFile(path.join(forgeDir, 'build.txt'), '2026-12-22\n');
  if (broken) return;
  const files = {
    'gamechangers.txt': 'Sol Ring\n',
    'mass-land-denial.txt': 'Sol Ring\n',
    'extra-turns.txt': '',
    'chained-extra-turns.txt': '',
    'commander-bracket-combos.txt': '# comment\nearly_game | Sol Ring | Arcane Signet\n',
  };
  for (const [file, value] of Object.entries(files)) {
    await writeFile(path.join(forgeDir, 'res', 'lists', file), value);
  }
}

function fixtureFetch({ fail = new Set(), onFetch = null, extraDeck = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), signal: options.signal });
    if (onFetch) await onFetch(url, options);
    if (url === BULK_DATA_URL) {
      return Response.json({
        data: [
          { type: 'oracle_cards', download_uri: ORACLE_URL },
          { type: 'oracle_tags', download_uri: TAGS_URL, updated_at: '2026-12-01T00:00:00Z' },
        ],
      });
    }
    if (url === ORACLE_URL) {
      if (fail.has('cards')) return new Response(null, { status: 500 });
      return new Response(`[\n${CARDS.map((card) => JSON.stringify(card)).join(',\n')}\n]`);
    }
    if (url === TAGS_URL) {
      if (fail.has('tags')) return new Response(null, { status: 500 });
      return new Response(TAGS_LINE);
    }
    if (url === PFIRPFEL_URL) {
      if (fail.has('refs')) return new Response(null, { status: 500 });
      return new Response(refsTar());
    }
    if (url === CEDH_DDB_URL) return Response.json([]);
    if (url === DECK_LIST_URL) {
      return Response.json({
        data: [
          {
            type: 'Commander Deck',
            releaseDate: '2024-01-01',
            name: 'Fixture Precon',
            fileName: 'fixture-precon',
          },
          ...(extraDeck
            ? [
                {
                  type: 'Commander Deck',
                  releaseDate: '2025-01-01',
                  name: 'Second Fixture Precon',
                  fileName: 'fixture-precon-2',
                },
              ]
            : []),
        ],
      });
    }
    if (url === DECK_URL('fixture-precon')) {
      return Response.json({
        data: {
          name: 'Fixture Precon',
          commander: [{ name: 'Fixture Captain' }],
          mainBoard: [{ name: 'Sol Ring', count: 1 }],
        },
      });
    }
    if (extraDeck && url === DECK_URL('fixture-precon-2')) {
      return Response.json({
        data: {
          name: 'Second Fixture Precon',
          commander: [{ name: 'Second Fixture Captain' }],
          mainBoard: [{ name: 'Sol Ring', count: 1 }],
        },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return calls;
}

async function readMeta(dataDir) {
  return JSON.parse(await readFile(path.join(dataDir, 'meta.json'), 'utf8'));
}

async function tempFiles(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await tempFiles(full));
    else if (entry.name.endsWith('.tmp')) found.push(full);
  }
  return found;
}

const PREVIOUS_META = {
  schemaVersion: 4,
  fields: ['name'],
  source: 'https://old.example/oracle.json',
  updated_at: '2020-01-01T00:00:00.000Z',
  fetched_at: '2020-01-02T00:00:00.000Z',
  count: 1,
  printings: null,
  oracle_tags: {
    source: ORACLE_TAG_SOURCE,
    updated_at: 'old-tags',
    fetched_at: 'old-tags-fetched',
    count: 2,
  },
  refs: { old: 'refs' },
  forge_lists: { old: 'forge' },
  forge_refs: null,
};

const SOURCES = ['cards', 'tags', 'refs', 'forge-lists'];

async function baseFixture() {
  const dir = await tempDir('kit-fetch-app-');
  const dataDir = path.join(dir, 'data');
  const forgeDir = path.join(dir, 'forge');
  await mkdir(dataDir);
  process.env.FORGE_HOME = forgeDir;
  return { dir, dataDir, forgeDir };
}

test('a card update fetches cards, tags, references and Forge lists in order', async () => {
  const { dataDir, forgeDir } = await baseFixture();
  await writeForge(forgeDir);
  const calls = fixtureFetch();
  const warnings = [];
  const rows = await fetchOracleCardData({
    dataDir,
    headers: { 'User-Agent': 'Fixture', Accept: 'application/json' },
    signal: new AbortController().signal,
    log() {},
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(rows, [
    { source: 'cards', status: 'updated' },
    { source: 'tags', status: 'updated' },
    { source: 'refs', status: 'updated' },
    { source: 'forge-lists', status: 'updated' },
  ]);
  assert.deepEqual(rows.map((row) => row.source), SOURCES);
  assert.deepEqual(warnings, []);
  assert.deepEqual((await readdir(dataDir)).sort(), [
    'cards.json',
    FORGE_LISTS_FILE,
    'meta.json',
    ORACLE_TAGS_FILE,
    'precons',
    REFS_FILE,
  ]);
  assert.deepEqual(await tempFiles(dataDir), []);
  const meta = await readMeta(dataDir);
  assert.equal(meta.schemaVersion, 4);
  assert.equal(meta.count, CARDS.length);
  assert.equal(meta.printings, null);
  assert.equal(meta.forge_refs, null);
  assert.equal(meta.oracle_tags.source, ORACLE_TAG_SOURCE);
  assert.equal(meta.oracle_tags.updated_at, '2026-12-01T00:00:00Z');
  assert.equal(typeof meta.oracle_tags.fetched_at, 'string');
  assert.ok(meta.oracle_tags.count > 0);
  assert.equal(meta.refs.decks, 2);
  assert.equal(meta.refs.cedh, 0);
  assert.equal(typeof meta.refs.fetched_at, 'string');
  assert.equal(meta.forge_lists.build, '2026-12-22');
  assert.equal(meta.forge_lists.combos, 1);
  assert.equal(calls.some((call) => call.url === ORACLE_URL), true);
  assert.equal(calls.some((call) => call.url === TAGS_URL), true);
  assert.equal(calls.some((call) => call.url === PFIRPFEL_URL), true);
});

for (const source of ['tags', 'refs', 'forge-lists']) {
  test(`${source} failing alone keeps its old file and metadata entry while the others update`, async () => {
    const { dataDir, forgeDir } = await baseFixture();
    const fileName = source === 'tags' ? ORACLE_TAGS_FILE : source === 'refs' ? REFS_FILE : FORGE_LISTS_FILE;
    const metaKey = source === 'tags' ? 'oracle_tags' : source === 'refs' ? 'refs' : 'forge_lists';
    const oldBytes = Buffer.from(`{"old":"${source}"}\n`);
    await writeFile(path.join(dataDir, fileName), oldBytes);
    await writeFile(path.join(dataDir, 'meta.json'), JSON.stringify(PREVIOUS_META));
    if (source === 'forge-lists') await writeForge(forgeDir, { broken: true });
    else await writeForge(forgeDir);
    fixtureFetch({ fail: new Set(source === 'tags' || source === 'refs' ? [source] : []) });
    const warnings = [];
    const rows = await fetchOracleCardData({
      dataDir,
      headers: {},
      log() {},
      warn: (message) => warnings.push(message),
    });
    assert.deepEqual(rows, [
      { source: 'cards', status: 'updated' },
      { source: 'tags', status: source === 'tags' ? 'kept' : 'updated' },
      { source: 'refs', status: source === 'refs' ? 'kept' : 'updated' },
      { source: 'forge-lists', status: source === 'forge-lists' ? 'kept' : 'updated' },
    ]);
    assert.deepEqual(await readFile(path.join(dataDir, fileName)), oldBytes);
    assert.ok(warnings.some((message) => message.includes(`Deck builder data: ${source} was not updated`)));
    const meta = await readMeta(dataDir);
    assert.deepEqual(meta[metaKey], PREVIOUS_META[metaKey]);
    if (source !== 'tags') assert.equal(meta.oracle_tags.updated_at, '2026-12-01T00:00:00Z');
    if (source !== 'refs') assert.notDeepEqual(meta.refs, PREVIOUS_META.refs);
    if (source !== 'forge-lists') assert.notDeepEqual(meta.forge_lists, PREVIOUS_META.forge_lists);
    assert.deepEqual(await tempFiles(dataDir), []);
  });

  test(`${source} failing alone with no old file reports missing`, async () => {
    const { dataDir, forgeDir } = await baseFixture();
    const fileName = source === 'tags' ? ORACLE_TAGS_FILE : source === 'refs' ? REFS_FILE : FORGE_LISTS_FILE;
    const metaKey = source === 'tags' ? 'oracle_tags' : source === 'refs' ? 'refs' : 'forge_lists';
    if (source === 'forge-lists') await writeForge(forgeDir, { broken: true });
    else await writeForge(forgeDir);
    fixtureFetch({ fail: new Set(source === 'tags' || source === 'refs' ? [source] : []) });
    const warnings = [];
    const rows = await fetchOracleCardData({
      dataDir,
      headers: {},
      log() {},
      warn: (message) => warnings.push(message),
    });
    assert.deepEqual(rows, [
      { source: 'cards', status: 'updated' },
      { source: 'tags', status: source === 'tags' ? 'missing' : 'updated' },
      { source: 'refs', status: source === 'refs' ? 'missing' : 'updated' },
      { source: 'forge-lists', status: source === 'forge-lists' ? 'missing' : 'updated' },
    ]);
    assert.equal(existsSync(path.join(dataDir, fileName)), false);
    assert.ok(warnings.some((message) => message.includes(`Deck builder data: ${source} was not updated`)));
    const meta = await readMeta(dataDir);
    assert.equal(meta[metaKey], null);
    assert.deepEqual(await tempFiles(dataDir), []);
  });
}

test('no Forge folder reports not-installed without failing', async () => {
  const { dataDir, forgeDir } = await baseFixture();
  const calls = fixtureFetch();
  const warnings = [];
  const rows = await fetchOracleCardData({
    dataDir,
    headers: {},
    log() {},
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(rows, [
    { source: 'cards', status: 'updated' },
    { source: 'tags', status: 'updated' },
    { source: 'refs', status: 'updated' },
    { source: 'forge-lists', status: 'not-installed' },
  ]);
  assert.equal(existsSync(forgeDir), false);
  assert.equal(existsSync(path.join(dataDir, FORGE_LISTS_FILE)), false);
  assert.equal((await readMeta(dataDir)).forge_lists, null);
  assert.equal(warnings.some((message) => message.includes('Deck builder data')), false);
  assert.equal(calls.length > 0, true);
});

test('a card file HTTP 500 with a previous meta keeps cards and still updates the other sources', async () => {
  const { dataDir, forgeDir } = await baseFixture();
  await writeForge(forgeDir);
  const oldCards = Buffer.from('[{"name":"Old card"}]\n');
  await writeFile(path.join(dataDir, 'cards.json'), oldCards);
  await writeFile(path.join(dataDir, 'meta.json'), JSON.stringify(PREVIOUS_META));
  fixtureFetch({ fail: new Set(['cards']) });
  const warnings = [];
  const rows = await fetchOracleCardData({
    dataDir,
    headers: {},
    log() {},
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(rows, [
    { source: 'cards', status: 'kept' },
    { source: 'tags', status: 'updated' },
    { source: 'refs', status: 'updated' },
    { source: 'forge-lists', status: 'updated' },
  ]);
  assert.deepEqual(await readFile(path.join(dataDir, 'cards.json')), oldCards);
  assert.ok(warnings.some((message) => message.includes('Deck builder data: cards was not updated')));
  const meta = await readMeta(dataDir);
  for (const key of ['schemaVersion', 'fields', 'source', 'updated_at', 'fetched_at', 'count', 'printings', 'forge_refs']) {
    assert.deepEqual(meta[key], PREVIOUS_META[key], key);
  }
  assert.equal(meta.oracle_tags.updated_at, '2026-12-01T00:00:00Z');
  assert.notDeepEqual(meta.refs, PREVIOUS_META.refs);
  assert.notDeepEqual(meta.forge_lists, PREVIOUS_META.forge_lists);
  assert.deepEqual(await tempFiles(dataDir), []);
});

test('cancelling during the references download marks remaining sources kept or missing and leaves no temp files', async () => {
  const { dataDir, forgeDir } = await baseFixture();
  await writeForge(forgeDir);
  const oldRefs = Buffer.from('{"old":"refs"}\n');
  await writeFile(path.join(dataDir, REFS_FILE), oldRefs);
  const controller = new AbortController();
  fixtureFetch({
    onFetch: async (url) => {
      if (url === PFIRPFEL_URL) {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
    },
  });
  const warnings = [];
  const rows = await fetchOracleCardData({
    dataDir,
    headers: {},
    signal: controller.signal,
    log() {},
    warn: (message) => warnings.push(message),
  });
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(rows, [
    { source: 'cards', status: 'updated' },
    { source: 'tags', status: 'updated' },
    { source: 'refs', status: 'kept' },
    { source: 'forge-lists', status: 'missing' },
  ]);
  assert.deepEqual(await readFile(path.join(dataDir, REFS_FILE)), oldRefs);
  assert.equal(existsSync(path.join(dataDir, FORGE_LISTS_FILE)), false);
  assert.deepEqual(await tempFiles(dataDir), []);
  assert.ok(warnings.length >= 2);
});

test('a second app card update sees newly released precons without re-downloading cached deck files', async () => {
  const { dataDir, forgeDir } = await baseFixture();
  await writeForge(forgeDir);
  const firstCalls = fixtureFetch();
  await fetchOracleCardData({ dataDir, headers: {}, log() {}, warn() {} });
  const secondCalls = fixtureFetch({ extraDeck: true });
  const rows = await fetchOracleCardData({ dataDir, headers: {}, log() {}, warn() {} });
  assert.equal(rows.find((row) => row.source === 'refs').status, 'updated');
  const refs = JSON.parse(await readFile(path.join(dataDir, REFS_FILE), 'utf8'));
  assert.deepEqual(
    refs.decks.filter((deck) => deck.source === 'precons').map((deck) => deck.name).sort(),
    ['Fixture Precon', 'Second Fixture Precon'],
  );
  const allCalls = [...firstCalls, ...secondCalls];
  assert.equal(allCalls.filter((call) => call.url === DECK_URL('fixture-precon')).length, 1);
  assert.equal(allCalls.filter((call) => call.url === DECK_URL('fixture-precon-2')).length, 1);
  assert.equal(allCalls.filter((call) => call.url === DECK_LIST_URL).length, 2);
});

test('fetchRefs without latestPrecons keeps the pinned precon catalog across runs', async () => {
  const { dataDir, forgeDir } = await baseFixture();
  await writeForge(forgeDir);
  const firstCalls = fixtureFetch();
  await fetchRefs({ dataDir, log() {}, warn() {} });
  const secondCalls = fixtureFetch();
  await fetchRefs({ dataDir, log() {}, warn() {} });
  const allCalls = [...firstCalls, ...secondCalls];
  assert.equal(allCalls.filter((call) => call.url === DECK_LIST_URL).length, 1);
});

test('the CLI fetchOracleCards still removes a stale tag file on failure', async () => {
  const { dataDir, forgeDir } = await baseFixture();
  const staleTags = Buffer.from('{"tags":{"old":[]}}\n');
  await writeFile(path.join(dataDir, ORACLE_TAGS_FILE), staleTags);
  const calls = fixtureFetch({ fail: new Set(['tags']) });
  const result = await fetchOracleCards({
    dataDir,
    log() {},
    warn() {},
  });
  assert.equal(result.oracle_tags, null);
  assert.equal(existsSync(path.join(dataDir, ORACLE_TAGS_FILE)), false);
  assert.equal(existsSync(path.join(dataDir, 'cards.json')), true);
  assert.equal((await readMeta(dataDir)).oracle_tags, null);
  assert.equal(calls.some((call) => call.url === TAGS_URL), true);
  assert.deepEqual(await tempFiles(dataDir), []);
});
