import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  aggregateForgeNetDecks,
  EXACT_NET_DECKS_LOAD_BUDGET_MS,
  EXACT_NET_DECKS_SIZE_BUDGET,
  exactNetDeckFile,
  loadForgeNetDeckExact,
  loadForgeNetDecks,
  mergeForgeNetDeckExact,
  parseNetDeck,
  parseNetDeckList,
  readZipEntries,
  writeForgeRefs,
} from '../lib/forge-refs.mjs';
import { mergeInclusion } from '../lib/refs.mjs';

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const b of buf) {
    c = (crc ^ b) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(files, { zip64 = false } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, text, method } of files) {
    const data = Buffer.from(text);
    const body = method === 8 ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    locals.push(local, nameBuf, body);
    offset += 30 + nameBuf.length + body.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : files.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const DCK = `[metadata]
Name=Test Deck
[Commander]
1 Atraxa, Praetors' Voice|OTC|1
[Main]
1 Sol Ring|C21
4 Island
`;

test('zip reader handles stored and deflated entries', () => {
  const zip = makeZip([
    { name: 'a.dck', text: DCK, method: 8 },
    { name: 'sub/b.txt', text: 'plain', method: 0 },
  ]);
  const entries = readZipEntries(zip);
  assert.deepEqual(entries.map((e) => e.name), ['a.dck', 'sub/b.txt']);
  assert.equal(entries[0].data.toString(), DCK);
  assert.equal(entries[1].data.toString(), 'plain');
});

test('zip reader refuses non-zips and zip64', () => {
  assert.throws(() => readZipEntries(Buffer.from('not a zip at all, just text')), /end of central directory/);
  assert.throws(() => readZipEntries(makeZip([{ name: 'a', text: 'x', method: 0 }], { zip64: true })), /zip64/);
});

test('parseNetDeck builds the reference deck shape and strips |SET suffixes', () => {
  assert.deepEqual(parseNetDeck(DCK, 'x/test.dck', 'Some List'), {
    source: 'forge-extras/Some List',
    name: 'Test Deck',
    file: 'x/test.dck',
    commanders: ["Atraxa, Praetors' Voice"],
    cards: [{ name: 'Sol Ring', quantity: 1 }, { name: 'Island', quantity: 4 }],
  });
});

test('parseNetDeck keeps a deck with no commander and names it from the file', () => {
  const deck = parseNetDeck('[Main]\n1 Sol Ring\n', 'dir/Fun Deck.dck', 'L');
  assert.deepEqual(deck.commanders, []);
  assert.equal(deck.name, 'Fun Deck');
});

test('parseNetDeckList reads Name | URL lines', () => {
  assert.deepEqual(parseNetDeckList('A | B | https://x.test/a.zip\n\nC | https://x.test/c.zip\n'), [
    { name: 'A | B', url: 'https://x.test/a.zip' },
    { name: 'C', url: 'https://x.test/c.zip' },
  ]);
  assert.throws(() => parseNetDeckList('no url here'), /Bad net deck list line/);
});

test('aggregateForgeNetDecks groups by sorted commanders and drops commanderless decks', () => {
  const { groups, withoutCommander } = aggregateForgeNetDecks([
    {
      source: 'forge-extras/edhrec',
      commanders: ['Tymna the Weaver', 'Ravos, Soultender'],
      cards: [
        { name: 'Sol Ring', quantity: 1 },
        { name: 'Sol Ring', quantity: 1 }, // one deck counts the card once
        { name: 'Plains', quantity: 5 },
      ],
    },
    {
      source: 'forge-extras/edhrec-average',
      commanders: ['Ravos, Soultender', 'Tymna the Weaver'],
      cards: [{ name: 'Cultivate', quantity: 1 }],
    },
    {
      source: 'forge-extras/edhrec',
      commanders: ['Atraxa, Praetors\u2019 Voice'],
      cards: [{ name: 'Sol Ring', quantity: 1 }],
    },
    { source: 'forge-extras/edhrec', commanders: [], cards: [{ name: 'Sol Ring', quantity: 1 }] },
  ]);
  assert.equal(withoutCommander, 1);
  assert.deepEqual(Object.keys(groups).sort(), [
    'Atraxa, Praetors\u2019 Voice',
    'Ravos, Soultender + Tymna the Weaver',
  ]);
  const partners = groups['Ravos, Soultender + Tymna the Weaver'];
  assert.deepEqual(partners.commanders, ['Ravos, Soultender', 'Tymna the Weaver']);
  assert.equal(partners.decks, 2);
  assert.deepEqual(partners.sources, { 'forge-extras/edhrec': 1, 'forge-extras/edhrec-average': 1 });
  assert.deepEqual(partners.cards, { 'Sol Ring': 1, Plains: 1, Cultivate: 1 });
});

test('loaders return null when files are missing; write then load round-trips the aggregate', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'forge-refs-test-'));
  try {
    assert.equal(await loadForgeNetDecks(dir), null);
    const summary = await writeForgeRefs(dir, {
      netDecks: {
        archives: [{ name: 'edhrec', url: 'https://x.test/a.zip', bytes: 10, decks: 1 }],
        counts: { archives: 1, failed_archives: 0, decks: 1, decks_without_commander: 0 },
        decks: [
          {
            source: 'forge-extras/edhrec',
            name: 'A deck',
            commanders: ["Atraxa, Praetors' Voice"],
            cards: [{ name: 'Sol Ring', quantity: 1 }],
          },
          {
            source: 'forge-extras/edhrec',
            name: 'Another deck',
            commanders: ["Atraxa, Praetors' Voice"],
            cards: [{ name: 'Sol Ring', quantity: 1 }, { name: 'Cultivate', quantity: 1 }],
          },
          { source: 'forge-extras/edhrec', name: 'No commander', commanders: [], cards: [] },
        ],
      },
    });
    const netDecks = await loadForgeNetDecks(dir);
    assert.ok(netDecks.fetched_at);
    assert.equal(netDecks.decks, undefined);
    assert.equal(netDecks.archives.length, 1);
    assert.equal(netDecks.counts.groups, 1);
    assert.equal(netDecks.counts.decks, 2);
    assert.equal(netDecks.counts.decks_without_commander, 1);
    assert.deepEqual(netDecks.groups["Atraxa, Praetors' Voice"].cards, { 'Sol Ring': 2 });
    assert.equal(summary.net_decks.groups, 1);
    assert.equal(summary.net_decks.decks_without_commander, 1);
    assert.equal(Object.hasOwn(summary, 'pairings'), false);
    assert.deepEqual((await readdir(dir)).sort(), ['forge-net-decks-exact', 'forge-net-decks.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writing Forge refs without pairings still writes the net decks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'forge-refs-no-pairings-'));
  try {
    const summary = await writeForgeRefs(dir, {
      netDecks: {
        decks: [{
          source: 'forge-extras/test',
          name: 'Only net deck',
          commanders: ['Net Commander'],
          cards: [{ name: 'Sol Ring', quantity: 1 }],
        }],
      },
    });
    assert.equal(summary.net_decks.decks, 1);
    assert.equal(summary.net_decks.groups, 1);
    assert.equal((await loadForgeNetDecks(dir)).groups['Net Commander'].cards['Sol Ring'], 1);
    assert.deepEqual((await readdir(dir)).sort(), ['forge-net-decks-exact', 'forge-net-decks.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('exact supplements restore a low-count card in a 6-deck group and merge with another source', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'forge-refs-exact-'));
  try {
    const commanders = ['Six Deck Commander'];
    const key = commanders.join(' + ');
    const decks = Array.from({ length: 6 }, (_, index) => ({
      source: 'forge-extras/test',
      name: `Deck ${index}`,
      commanders,
      cards: [{ name: 'Always', quantity: 1 }, ...(index === 0 ? [{ name: 'Rare', quantity: 1 }] : [])],
    }));
    const summary = await writeForgeRefs(dir, { netDecks: { decks } });
    const trimmed = (await loadForgeNetDecks(dir)).groups[key];
    assert.equal(trimmed.trimmed_cards, 1);
    assert.deepEqual(trimmed.cards, { Always: 6 });
    const exact = await loadForgeNetDeckExact(dir, commanders);
    assert.deepEqual(exact.cards, { Rare: 1 });
    const merged = await mergeForgeNetDeckExact(dir, [trimmed]);
    assert.equal(merged.fallback, false);
    assert.deepEqual(merged.groups[0].cards, { Always: 6, Rare: 1 });

    const alone = mergeInclusion([{ source: 'forge-extras', decks: 6, cards: merged.groups[0].cards }]);
    assert.deepEqual(alone.rows.find((row) => row.name === 'Rare'), { name: 'Rare', count: 1 });
    const withOtherSource = mergeInclusion([
      { source: 'forge-extras', decks: 6, cards: merged.groups[0].cards },
      { source: 'pfirpfel', decks: 1, cards: [{ name: 'Rare' }] },
    ]);
    assert.equal(withOtherSource.n, 7);
    assert.deepEqual(withOtherSource.rows.find((row) => row.name === 'Rare'), { name: 'Rare', count: 2 });

    assert.ok(summary.net_decks.exact.bytes <= EXACT_NET_DECKS_SIZE_BUDGET);
    assert.equal((await readdir(path.join(dir, 'forge-net-decks-exact'))).length, 1);
    assert.ok((await stat(exactNetDeckFile(dir, commanders))).size <= EXACT_NET_DECKS_SIZE_BUDGET);
    const started = performance.now();
    await mergeForgeNetDeckExact(dir, [trimmed]);
    assert.ok(performance.now() - started < EXACT_NET_DECKS_LOAD_BUDGET_MS);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a 40-deck group restores counts equal to a census of its source decks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'forge-refs-census-'));
  try {
    const commanders = ['Census Commander'];
    const decks = Array.from({ length: 40 }, (_, index) => ({
      source: 'forge-extras/test',
      name: `Deck ${index}`,
      commanders,
      cards: Array.from({ length: 40 }, (_, card) => (card <= index ? { name: `Card ${card}`, quantity: 1 } : null)).filter(Boolean),
    }));
    const census = new Map();
    for (const deck of decks) {
      for (const card of new Set(deck.cards.map((entry) => entry.name))) census.set(card, (census.get(card) ?? 0) + 1);
    }
    await writeForgeRefs(dir, { netDecks: { decks } });
    const trimmed = (await loadForgeNetDecks(dir)).groups[commanders.join(' + ')];
    assert.equal(trimmed.trimmed_cards, 4);
    const merged = await mergeForgeNetDeckExact(dir, [trimmed]);
    assert.equal(merged.fallback, false);
    assert.deepEqual(merged.groups[0].cards, Object.fromEntries(census));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a missing exact file falls back to the trimmed group and keeps the fallback flag', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'forge-refs-fallback-'));
  try {
    const commanders = ['Fallback Commander'];
    const decks = Array.from({ length: 6 }, (_, index) => ({
      source: 'forge-extras/test',
      commanders,
      cards: [{ name: 'Always', quantity: 1 }, ...(index === 0 ? [{ name: 'Rare', quantity: 1 }] : [])],
    }));
    await writeForgeRefs(dir, { netDecks: { decks } });
    const trimmed = (await loadForgeNetDecks(dir)).groups[commanders.join(' + ')];
    await rm(exactNetDeckFile(dir, commanders));
    const merged = await mergeForgeNetDeckExact(dir, [trimmed]);
    assert.equal(merged.fallback, true);
    assert.deepEqual(merged.groups[0].cards, { Always: 6 });
    assert.equal(await loadForgeNetDeckExact(dir, commanders), null);
    assert.deepEqual(await mergeForgeNetDeckExact(dir, []), { groups: [], fallback: false });
    assert.equal(await loadForgeNetDeckExact(dir, ['No Such Commander']), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('no dataDir reads DATA_DIR and keeps the trim fallback when the exact file is absent', async () => {
  const commanders = [`Default Dir Test ${randomUUID()}`];
  const group = { commanders, decks: 6, trimmed_cards: 1, cards: { Always: 6 } };
  const merged = await mergeForgeNetDeckExact(undefined, [group]);
  assert.equal(merged.fallback, true);
  assert.deepEqual(merged.groups[0].cards, { Always: 6 });
  assert.equal(await loadForgeNetDeckExact(undefined, commanders), null);
});
