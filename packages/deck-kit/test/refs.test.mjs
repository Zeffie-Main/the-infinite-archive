import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCedhEntries, countInclusion, cedhEntriesFor, commanderEligibilityIssues, commanderSetMatches, deckFingerprint, dedupeRefDecks, excludeDeckCards, matchRefDecks, mergeInclusion, mergeInclusionCohorts, parseMtgo, readTar, referenceBracket, referenceCoverage, referenceSampleWarning, REF_SMALL_SAMPLE_DECKS } from '../lib/refs.mjs';
import { indexByName } from '../lib/data.mjs';
import { normalizeName } from '../lib/util.mjs';

function tarHeader({ name, size, typeflag = '0', prefix = '' }) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write(typeflag, 156, 'ascii');
  if (prefix) header.write(prefix, 345, 155, 'utf8');
  return header;
}

function tarBlock(name, content, { typeflag = '0', prefix = '' } = {}) {
  const data = Buffer.from(content, 'utf8');
  const header = tarHeader({ name, size: data.length, typeflag, prefix });
  const padding = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, padding ? Buffer.alloc(padding) : Buffer.alloc(0)]);
}

test('readTar extracts regular files and skips pax and non-regular entries', () => {
  const tar = Buffer.concat([
    tarBlock('pax_global_header', '52 comment=abc\n', { typeflag: 'g' }),
    tarBlock('commander-decks-main/', '', { typeflag: '5' }),
    tarBlock('commander-decks-main/paper/A.txt', '1 Sol Ring\n\n1 Alesha, Who Smiles at Death\n'),
    tarBlock('commander-decks-main/online/B.txt', '2 Mountain\n'),
    tarBlock('long', '1 Card\n', { prefix: 'commander-decks-main/paper/sub' }),
  ]);
  const buf = Buffer.concat([tar, Buffer.alloc(1024)]); // end-of-archive blocks
  const entries = readTar(buf);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    [
      'commander-decks-main/paper/A.txt',
      'commander-decks-main/online/B.txt',
      'commander-decks-main/paper/sub/long',
    ],
  );
  assert.equal(entries[0].data.toString('utf8'), '1 Sol Ring\n\n1 Alesha, Who Smiles at Death\n');
});

test('parseMtgo reads a main block, a blank line, and a commander block', () => {
  const parsed = parseMtgo('1 Sol Ring\n1 Arcane Signet\n2 Mountain\n\n1 Alesha, Who Smiles at Death\n');
  assert.deepEqual(parsed.commanders, ['Alesha, Who Smiles at Death']);
  assert.deepEqual(parsed.cards, [
    { name: 'Sol Ring', quantity: 1 },
    { name: 'Arcane Signet', quantity: 1 },
    { name: 'Mountain', quantity: 2 },
  ]);
});

test('parseMtgo reads partner commanders', () => {
  const parsed = parseMtgo('1 Card A\n1 Card B\n\n1 Ravos, Soultender\n1 Tymna the Weaver\n');
  assert.deepEqual(parsed.commanders, ['Ravos, Soultender', 'Tymna the Weaver']);
  assert.deepEqual(parsed.cards.map((card) => card.name), ['Card A', 'Card B']);
});

test('parseMtgo keeps a file with no blank line as commanders: []', () => {
  const parsed = parseMtgo('1 Sol Ring\n2 Mountain\n');
  assert.deepEqual(parsed.commanders, []);
  assert.equal(parsed.cards.length, 2);
});

test('parseMtgo handles commander-first files and \\r-only line endings', () => {
  const first = parseMtgo("1 Abdel Adrian, Gorion's Ward\n1 Candlekeep Sage\n\n1 Sol Ring\n");
  assert.deepEqual(first.commanders, ["Abdel Adrian, Gorion's Ward", 'Candlekeep Sage']);
  assert.deepEqual(first.cards.map((card) => card.name), ['Sol Ring']);
  const cr = parseMtgo('1 Sol Ring\r1 Arcane Signet\r1 Mind Stone\r\r1 Djeru and Hazoret\r');
  assert.deepEqual(cr.commanders, ['Djeru and Hazoret']);
  assert.deepEqual(cr.cards.map((card) => card.name), ['Sol Ring', 'Arcane Signet', 'Mind Stone']);
});

test('matchRefDecks matches a partner and a face name after resolution', () => {
  const cards = [
    { oracle_id: 'ravos', name: 'Ravos, Soultender', type_line: 'Legendary Creature — Human Cleric', legalities: { commander: 'legal' } },
    { oracle_id: 'tymna', name: 'Tymna the Weaver', type_line: 'Legendary Creature — Human Cleric', legalities: { commander: 'legal' } },
    {
      oracle_id: 'esika',
      name: 'Esika, God of the Tree // The Prismatic Bridge',
      type_line: 'Legendary Creature — God',
      legalities: { commander: 'legal' },
      faces: [{ name: 'Esika, God of the Tree' }, { name: 'The Prismatic Bridge' }],
    },
  ];
  const index = indexByName(cards);
  const canon = (name) => index.get(normalizeName(name))?.name ?? null;
  const decks = [
    { source: 'pfirpfel', name: 'Clerics', commanders: ['Ravos, Soultender', 'Tymna the Weaver'] },
    { source: 'pfirpfel', name: 'Bridge', commanders: ['Esika, God of the Tree // The Prismatic Bridge'] },
  ];
  const partner = matchRefDecks(decks, ['Tymna the Weaver'].map(canon).filter(Boolean));
  assert.equal(partner.length, 1);
  assert.equal(partner[0].name, 'Clerics');
  assert.equal(partner[0].matchedCommander, 'Tymna the Weaver');
  const face = matchRefDecks(decks, ['The Prismatic Bridge'].map(canon).filter(Boolean));
  assert.equal(face.length, 1);
  assert.equal(face[0].name, 'Bridge');
  assert.equal(face[0].matchedCommander, 'Esika, God of the Tree // The Prismatic Bridge');
  const front = matchRefDecks(
    [{ source: 'pfirpfel', name: 'Bridge front', commanders: ['Esika, God of the Tree'] }],
    ['Esika, God of the Tree // The Prismatic Bridge'],
  );
  assert.equal(front.length, 1);
  assert.equal(front[0].matchedCommander, 'Esika, God of the Tree');
});

test('countInclusion counts cards across decks and skips basic lands', () => {
  const decks = [
    {
      name: 'A',
      cards: [
        { name: 'Sol Ring', basic: false },
        { name: 'Arcane Signet', basic: false },
        { name: 'Plains', basic: true },
        { name: 'Sol Ring', basic: false }, // same card twice in one deck counts once
      ],
    },
    {
      name: 'B',
      cards: [
        { name: 'Sol Ring', basic: false },
        { name: 'Island', basic: true },
        { name: 'Cultivate', basic: false },
      ],
    },
  ];
  assert.deepEqual(countInclusion(decks), [
    { name: 'Sol Ring', count: 2 },
    { name: 'Arcane Signet', count: 1 },
    { name: 'Cultivate', count: 1 },
  ]);
});

test('mergeInclusion adds a deck list and an aggregated net-deck group', () => {
  const merged = mergeInclusion([
    {
      source: 'pfirpfel',
      decks: 1,
      cards: [
        { name: 'Sol Ring' },
        { name: 'Arcane Signet' },
        { name: 'Plains', basic: true },
      ],
    },
    {
      source: 'forge-extras',
      decks: 5,
      cards: [
        { name: 'Sol Ring', count: 4 },
        { name: 'Cultivate', count: 3 },
        { name: 'Island', basic: true },
      ],
    },
  ]);
  assert.equal(merged.n, 6);
  assert.deepEqual(merged.sources, [
    { source: 'forge-extras', decks: 5 },
    { source: 'pfirpfel', decks: 1 },
  ]);
  assert.deepEqual(merged.rows, [
    { name: 'Sol Ring', count: 5 },
    { name: 'Cultivate', count: 3 },
    { name: 'Arcane Signet', count: 1 },
  ]);
});

test('referenceBracket accepts only a stated numeric bracket from 1 to 5', () => {
  assert.equal(referenceBracket({ bracket: 1 }), 1);
  assert.equal(referenceBracket({ bracket: 5 }), 5);
  assert.equal(referenceBracket({ bracket: '4' }), 4);
  assert.equal(referenceBracket({ declared_bracket: 3 }), 3);
  assert.equal(referenceBracket({ bracket: 0 }), null);
  assert.equal(referenceBracket({ bracket: 6 }), null);
  assert.equal(referenceBracket({ bracket: true }), null);
  assert.equal(referenceBracket({ bracket: null }), null);
  // A cEDH section, precon status or event format is not a stated bracket.
  assert.equal(referenceBracket({ section: 'COMPETITIVE' }), null);
  assert.equal(referenceBracket({ format: 'cEDH' }), null);
});

test('mergeInclusionCohorts keeps known brackets separate and puts missing evidence in unknown', () => {
  const units = [
    { source: 'precons', decks: 1, bracket: 3, cards: [{ name: 'A' }] },
    { source: 'precons', decks: 1, bracket: 3, cards: [{ name: 'A' }, { name: 'B' }] },
    { source: 'archidekt', decks: 1, bracket: 5, cards: [{ name: 'A' }] },
    { source: 'pfirpfel', decks: 1, cards: [{ name: 'B' }] },
    { source: 'topdeck', decks: 2, cards: { A: 1 } },
  ];
  const { known, cohorts } = mergeInclusionCohorts(units);
  assert.equal(known, true);
  assert.deepEqual(cohorts.map((cohort) => cohort.bracket), [3, 5, null]);
  assert.equal(cohorts[0].n, 2);
  assert.deepEqual(cohorts[0].sources, [{ source: 'precons', decks: 2 }]);
  assert.deepEqual(cohorts[0].rows, [{ name: 'A', count: 2 }, { name: 'B', count: 1 }]);
  assert.equal(cohorts[1].n, 1);
  assert.deepEqual(cohorts[1].rows, [{ name: 'A', count: 1 }]);
  assert.equal(cohorts[2].n, 3);
  assert.deepEqual(cohorts[2].sources, [{ source: 'pfirpfel', decks: 1 }, { source: 'topdeck', decks: 2 }]);
  assert.deepEqual(cohorts[2].rows, [{ name: 'A', count: 1 }, { name: 'B', count: 1 }]);
});

test('mergeInclusionCohorts reports no known evidence when every bracket is missing or invalid', () => {
  const { known, cohorts } = mergeInclusionCohorts([
    { source: 'pfirpfel', decks: 1, cards: [{ name: 'A' }] },
    { source: 'archidekt', decks: 1, bracket: 6, cards: [{ name: 'A' }] },
  ]);
  assert.equal(known, false);
  assert.equal(cohorts.length, 1);
  assert.equal(cohorts[0].bracket, null);
  assert.equal(cohorts[0].n, 2);
});

test('deckFingerprint normalizes order and ignores commander entries in the card list', () => {
  const cards = [
    { name: 'Sol Ring', quantity: 1 },
    { name: 'Island', quantity: 4 },
  ];
  const mirrored = {
    commanders: ['Beta', 'Alpha'],
    // Archidekt lists the commander with the cards; the refs sources do not.
    cards: [{ name: 'Alpha', quantity: 1 }, { name: ' island ', quantity: 4 }, { name: 'sol ring', quantity: 1 }],
  };
  assert.equal(deckFingerprint({ commanders: ['Alpha', 'Beta'], cards }), deckFingerprint(mirrored));
  assert.equal(
    deckFingerprint({ commanders: ['Alpha'], cards: [{ name: 'Sol Ring', quantity: 1 }, { name: 'Sol Ring', quantity: 2 }] }),
    deckFingerprint({ commanders: ['Alpha'], cards: [{ name: 'Sol Ring', quantity: 3 }] }),
  );
  assert.notEqual(
    deckFingerprint({ commanders: ['Alpha'], cards }),
    deckFingerprint({ commanders: ['Alpha'], cards: [{ name: 'Sol Ring', quantity: 1 }, { name: 'Island', quantity: 5 }] }),
  );
  assert.equal(deckFingerprint({ commanders: [], cards }), null);
  assert.equal(deckFingerprint({ commanders: ['Alpha'], cards: [] }), null);
  assert.equal(deckFingerprint({ commanders: ['Alpha'], cards: { 'Sol Ring': 1 } }), null);
  assert.equal(deckFingerprint({ commanders: ['Alpha'], cards: [{ name: 'Sol Ring', quantity: 2.5 }] }), null);
  assert.equal(deckFingerprint({ commanders: ['Alpha'], cards: [{ name: 'Sol Ring' }] }), null);
});

test('dedupeRefDecks counts an exact mirrored list once and keeps its provenance', () => {
  const cards = [{ name: 'Sol Ring', quantity: 1 }, { name: 'Island', quantity: 10 }];
  const { kept, skipped } = dedupeRefDecks([
    { source: 'pfirpfel', name: 'First copy', commanders: ['Alpha'], cards },
    { source: 'precons', name: 'Mirrored copy', commanders: ['Alpha'], cards: [...cards].reverse() },
    { source: 'pfirpfel', name: 'Same commander, different list', commanders: ['Alpha'], cards: [{ name: 'Sol Ring', quantity: 1 }] },
  ]);
  assert.equal(skipped, 1);
  assert.deepEqual(kept.map((deck) => deck.name), ['First copy', 'Same commander, different list']);
  assert.deepEqual(kept[0].provenance, ['pfirpfel', 'precons']);
});

test('dedupeRefDecks leaves aggregate-only and incomplete records alone', () => {
  const group = { source: 'forge-extras', commanders: ['Alpha'], decks: 2, cards: { 'Sol Ring': 2 } };
  const groupCopy = { source: 'topdeck', commanders: ['Alpha'], decks: 2, cards: { 'Sol Ring': 2 } };
  const groupList = { source: 'forge-extras', commanders: ['Alpha'], decks: 2, cards: [{ name: 'Sol Ring', quantity: 2 }] };
  const groupListCopy = { source: 'topdeck', commanders: ['Alpha'], decks: 2, cards: [{ name: 'Sol Ring', quantity: 2 }] };
  const noCards = { source: 'pfirpfel', commanders: ['Alpha'], cards: [] };
  const noCommander = { source: 'pfirpfel', commanders: [], cards: [{ name: 'Sol Ring', quantity: 1 }] };
  const noCardName = { source: 'pfirpfel', commanders: ['Alpha'], cards: [{ quantity: 1 }] };
  const { kept, skipped } = dedupeRefDecks([group, groupCopy, groupList, groupListCopy, noCards, noCommander, noCardName]);
  assert.equal(skipped, 0);
  assert.equal(kept.length, 7);
});

test('matchRefDecks counts mirrored lists once and keeps different lists apart', () => {
  const cards = [{ name: 'Sol Ring', quantity: 1 }];
  const matches = matchRefDecks([
    { source: 'pfirpfel', name: 'First copy', commanders: ['Alpha'], cards },
    { source: 'precons', name: 'Mirrored copy', commanders: ['Alpha'], cards },
    { source: 'pfirpfel', name: 'Different list', commanders: ['Alpha'], cards: [{ name: 'Cultivate', quantity: 1 }] },
  ], ['Alpha']);
  assert.deepEqual(matches.map((deck) => deck.name), ['First copy', 'Different list']);
  assert.deepEqual(matches[0].provenance, ['pfirpfel', 'precons']);
});

test('commanderSetMatches requires the same canonical commander set', () => {
  assert.equal(commanderSetMatches(['Ravos, Soultender', 'Tymna the Weaver'], ['Tymna the Weaver', 'Ravos, Soultender']), true);
  assert.equal(commanderSetMatches(['Esika, God of the Tree'], ['Esika, God of the Tree // The Prismatic Bridge']), true);
  assert.equal(commanderSetMatches(['Ravos, Soultender'], ['Ravos, Soultender', 'Tymna the Weaver']), false);
  assert.equal(commanderSetMatches(['Ravos, Soultender', 'Tymna the Weaver'], ['Ravos, Soultender', 'Silas Renn, Seeker Adept']), false);
  assert.equal(commanderSetMatches(['Ravos, Soultender', 'Tymna the Weaver', 'Third'], ['Ravos, Soultender', 'Tymna the Weaver']), false);
  assert.equal(commanderSetMatches(['Ravos, Soultender', 'Tymna the Weaver'], []), false);
  assert.equal(commanderSetMatches([], ['Ravos, Soultender', 'Tymna the Weaver']), false);
  assert.equal(commanderSetMatches('Ravos, Soultender', ['Ravos, Soultender']), false);
});

test('commanderEligibilityIssues explains a known ineligible card', () => {
  const bolt = {
    name: 'Lightning Bolt',
    oracle_id: 'bolt',
    type_line: 'Instant',
    oracle_text: 'Lightning Bolt deals 3 damage to any target.',
    legalities: { commander: 'legal' },
  };
  const issues = commanderEligibilityIssues(['Lightning Bolt'], new Map([[normalizeName('Lightning Bolt'), bolt]]));
  assert.equal(issues.length, 1);
  assert.equal(issues[0].status, 'fail');
  assert.match(issues[0].message, /^Lightning Bolt can't be a commander:/);
  assert.match(issues[0].message, /legendary creature/);
});

test('commanderEligibilityIssues stays silent for an eligible commander', () => {
  const adeline = {
    name: 'Adeline, Resplendent Cathar',
    oracle_id: 'adeline',
    type_line: 'Legendary Creature — Human Knight',
    oracle_text: 'Vigilance. Whenever you attack, create a 1/1 white Human Soldier creature token.',
    legalities: { commander: 'legal' },
  };
  assert.deepEqual(commanderEligibilityIssues(['Adeline, Resplendent Cathar'], new Map([[normalizeName('Adeline, Resplendent Cathar'), adeline]])), []);
});

test('commanderEligibilityIssues accepts Grist through its off-battlefield creature clause', () => {
  const grist = {
    name: 'Grist, the Hunger Tide',
    oracle_id: 'grist-the-hunger-tide',
    type_line: 'Legendary Planeswalker — Grist',
    oracle_text:
      "As long as Grist isn't on the battlefield, it's a 1/1 Insect creature in addition to its other types.\n+1: Create a 1/1 black and green Insect creature token.",
    legalities: { commander: 'legal' },
  };
  // #678: refs used to print "can't be a commander" for Grist.
  assert.deepEqual(
    commanderEligibilityIssues(['Grist, the Hunger Tide'], new Map([[normalizeName('Grist, the Hunger Tide'), grist]])),
    [],
  );
});

test('commanderEligibilityIssues reports missing facts as eligibility unknown', () => {
  const noType = {
    name: 'No Type Line',
    oracle_id: 'no-type',
    oracle_text: 'Flying',
    legalities: { commander: 'legal' },
  };
  const noLegality = {
    name: 'No Legality',
    oracle_id: 'no-legality',
    type_line: 'Legendary Creature — Human',
    oracle_text: 'Flying',
  };
  const index = new Map([
    [normalizeName('No Type Line'), noType],
    [normalizeName('No Legality'), noLegality],
  ]);
  assert.deepEqual(commanderEligibilityIssues(['Missing Card'], new Map()), [
    { name: 'Missing Card', status: 'unknown', message: 'Missing Card: eligibility unknown (card data is missing).' },
  ]);
  const issues = commanderEligibilityIssues(['No Type Line', 'No Legality'], index);
  assert.deepEqual(issues.map((issue) => issue.status), ['unknown', 'unknown']);
  assert.ok(issues.every((issue) => /eligibility unknown/.test(issue.message)));
});

test('commanderEligibilityIssues checks each half of a pair and keeps legal Background pairs silent', () => {
  const adeline = {
    name: 'Adeline, Resplendent Cathar',
    oracle_id: 'adeline',
    type_line: 'Legendary Creature — Human Knight',
    oracle_text: 'Vigilance.',
    legalities: { commander: 'legal' },
  };
  const bolt = {
    name: 'Lightning Bolt',
    oracle_id: 'bolt',
    type_line: 'Instant',
    oracle_text: 'Lightning Bolt deals 3 damage to any target.',
    legalities: { commander: 'legal' },
  };
  const background = {
    name: 'Candlekeep Sage',
    oracle_id: 'background',
    type_line: 'Legendary Enchantment — Background',
    oracle_text: 'Commander creatures you own have "When this enters, draw a card."',
    legalities: { commander: 'legal' },
  };
  const chooser = {
    name: 'Abdel Adrian, Gorion\'s Ward',
    oracle_id: 'chooser',
    type_line: 'Legendary Creature — Human Soldier',
    oracle_text: 'When Abdel Adrian enters, choose a Background.',
    legalities: { commander: 'legal' },
  };
  const index = new Map([
    [normalizeName(adeline.name), adeline],
    [normalizeName(bolt.name), bolt],
    [normalizeName(background.name), background],
    [normalizeName(chooser.name), chooser],
  ]);
  const pairIssues = commanderEligibilityIssues([adeline.name, bolt.name], index);
  assert.deepEqual(pairIssues.map((issue) => issue.name), ['Lightning Bolt']);
  assert.deepEqual(commanderEligibilityIssues([background.name, chooser.name], index), []);
});

test('commanderEligibilityIssues treats a banned Commander card as ineligible', () => {
  const banned = {
    name: 'Banned Legend',
    oracle_id: 'banned',
    type_line: 'Legendary Creature — Human',
    oracle_text: 'Flying.',
    legalities: { commander: 'banned' },
  };
  const issues = commanderEligibilityIssues(['Banned Legend'], new Map([[normalizeName('Banned Legend'), banned]]));
  assert.equal(issues.length, 1);
  assert.equal(issues[0].status, 'fail');
  assert.match(issues[0].message, /banned in Commander/);
});

test('matchRefDecks exactSet matches both partners and keeps the default union', () => {
  const cards = [{ name: 'Sol Ring', quantity: 1 }];
  const pair = ['Tymna the Weaver', 'Ravos, Soultender'];
  const decks = [
    { source: 'pfirpfel', name: 'Both', commanders: ['Ravos, Soultender', 'Tymna the Weaver'], cards },
    { source: 'pfirpfel', name: 'One partner', commanders: ['Tymna the Weaver'], cards: [{ name: 'Cultivate', quantity: 1 }] },
    { source: 'pfirpfel', name: 'Different partner', commanders: ['Ravos, Soultender', 'Silas Renn, Seeker Adept'], cards: [{ name: 'Cultivate', quantity: 1 }] },
    { source: 'pfirpfel', name: 'Extra commander', commanders: ['Ravos, Soultender', 'Tymna the Weaver', 'Third'], cards: [{ name: 'Cultivate', quantity: 1 }] },
    { source: 'precons', name: 'Mirrored both', commanders: ['Tymna the Weaver', 'Ravos, Soultender'], cards },
  ];
  const exact = matchRefDecks(decks, pair, { exactSet: true });
  assert.deepEqual(exact.map((deck) => deck.name), ['Both']);
  assert.deepEqual(exact[0].provenance, ['pfirpfel', 'precons']);
  assert.deepEqual(matchRefDecks(decks, pair).map((deck) => deck.name), ['Both', 'One partner', 'Different partner', 'Extra commander']);
  assert.deepEqual(
    matchRefDecks([{ name: 'Alias pair', commanders: ['Esika, God of the Tree', 'Tymna the Weaver'] }], ['Esika, God of the Tree // The Prismatic Bridge', 'Tymna the Weaver'], { exactSet: true }).map((deck) => deck.name),
    ['Alias pair'],
  );
  assert.deepEqual(matchRefDecks(decks, [], { exactSet: true }), []);
  assert.deepEqual(matchRefDecks(decks, ['No Such Commander', 'Also Missing'], { exactSet: true }), []);
});

test('cedhEntriesFor exactSet requires both partners and empty input stays empty', () => {
  const refs = {
    cedh: [
      { title: 'RogSi', commanders: ['Rograkh, Son of Rohgahh', 'Silas Renn, Seeker Adept'] },
      { title: 'Rog only', commanders: ['Rograkh, Son of Rohgahh'] },
      { title: 'Silas only', commanders: ['Silas Renn, Seeker Adept'] },
    ],
  };
  const pair = ['Rograkh, Son of Rohgahh', 'Silas Renn, Seeker Adept'];
  assert.deepEqual(cedhEntriesFor(refs, pair, { exactSet: true }).map((entry) => entry.title), ['RogSi']);
  assert.deepEqual(cedhEntriesFor(refs, pair).map((entry) => entry.title), ['RogSi', 'Rog only', 'Silas only']);
  assert.deepEqual(cedhEntriesFor(refs, [], { exactSet: true }), []);
  assert.deepEqual(cedhEntriesFor(refs, ['No Such Commander'], { exactSet: true }), []);
});

test('an exact cEDH pair matches in either order and a shared single partner is insufficient (#952)', () => {
  const refs = {
    cedh: [
      { title: 'Halana Tymna', commanders: ['Halana, Kessig Ranger', 'Tymna the Weaver'] },
      { title: 'Halana Alena', commanders: ['Halana, Kessig Ranger', 'Alena, Kessig Trapper'] },
      { title: 'Tymna only', commanders: ['Tymna the Weaver'] },
    ],
  };
  const forward = analyzeCedhEntries(refs, ['Halana, Kessig Ranger', 'Tymna the Weaver']);
  const reverse = analyzeCedhEntries(refs, ['Tymna the Weaver', 'Halana, Kessig Ranger']);
  assert.deepEqual(forward.map((entry) => entry.title), ['Halana Tymna']);
  assert.deepEqual(reverse.map((entry) => entry.title), ['Halana Tymna']);
  // Halana is shared with the Alena pair, but the whole set is not that pair.
  assert.deepEqual(analyzeCedhEntries(refs, ['Halana, Kessig Ranger', 'Alena, Kessig Trapper']).map((entry) => entry.title), ['Halana Alena']);
  assert.deepEqual(analyzeCedhEntries(refs, ['Halana, Kessig Ranger']), []);
  assert.deepEqual(analyzeCedhEntries(refs, ['Tymna the Weaver']).map((entry) => entry.title), ['Tymna only']);
  assert.deepEqual(analyzeCedhEntries(refs, ['Kinnan, Bonder Prodigy', 'Tymna the Weaver']), []);
  assert.deepEqual(analyzeCedhEntries(refs, []), []);
});

test('referenceCoverage counts only the exact pair when both commanders are requested', () => {
  const refs = {
    fetched_at: '2026-11-16T22:41:38.873Z',
    decks: [
      { source: 'precons', commanders: ['Ravos, Soultender', 'Tymna the Weaver'] },
      { source: 'pfirpfel', commanders: ['Tymna the Weaver'] },
      { source: 'precons', commanders: ['Ravos, Soultender', 'Silas Renn, Seeker Adept'] },
    ],
  };
  const coverage = referenceCoverage(refs, ['Ravos, Soultender', 'Tymna the Weaver']);
  assert.equal(coverage.count, 1);
  assert.deepEqual(coverage.sources, [{ source: 'precons', count: 1 }]);
  assert.equal(referenceCoverage(refs, []).count, 0);
});

test('referenceSampleWarning marks under ten decks as ideas, not frequencies', () => {
  assert.equal(REF_SMALL_SAMPLE_DECKS, 10);
  assert.equal(referenceSampleWarning(0), null);
  assert.equal(referenceSampleWarning(1), 'small sample: 1 deck; treat as ideas');
  assert.equal(referenceSampleWarning(9), 'small sample: 9 decks; treat as ideas');
  assert.equal(referenceSampleWarning(10), null);
  assert.equal(referenceSampleWarning(11), null);
  assert.equal(referenceSampleWarning(null), null);
  assert.equal(referenceSampleWarning('3'), 'small sample: 3 decks; treat as ideas');
});

test('excludeDeckCards hides canonical and face matches, not owned or unresolved rows', () => {
  const rows = [
    { name: 'Dusk // Dawn', count: 4 },
    { name: 'Dusk', count: 2 },
    { name: 'Sol Ring', count: 3, owned: true },
  ];
  const canonical = (name) => (name === 'Dusk' ? 'Dusk // Dawn' : name);
  assert.deepEqual(
    excludeDeckCards(rows, new Set(['dusk // dawn']), canonical).map((row) => row.name),
    ['Sol Ring'],
  );
  assert.deepEqual(
    excludeDeckCards(rows, new Set(), canonical).map((row) => row.name),
    ['Dusk // Dawn', 'Dusk', 'Sol Ring'],
  );
  assert.deepEqual(
    excludeDeckCards(rows, new Set(['unresolved card']), canonical).map((row) => row.name),
    ['Dusk // Dawn', 'Dusk', 'Sol Ring'],
  );
});

test('countInclusion and referenceCoverage count a mirrored list once', () => {
  const cards = [{ name: 'Sol Ring', basic: false, quantity: 1 }];
  const decks = [
    { source: 'pfirpfel', commanders: ['Alpha'], cards },
    { source: 'precons', commanders: ['Alpha'], cards },
  ];
  assert.deepEqual(countInclusion(decks), [{ name: 'Sol Ring', count: 1 }]);
  const merged = mergeInclusion(dedupeRefDecks(decks).kept);
  assert.equal(merged.n, 1);
  const coverage = referenceCoverage({ fetched_at: '2026-11-16T22:41:38.873Z', decks }, ['Alpha']);
  assert.equal(coverage.count, 1);
});

test('cedhEntriesFor returns entries for any of the commander names', () => {
  const refs = {
    cedh: [
      { title: 'Edric Turns', commanders: ['Edric, Spymaster of Trest'], section: 'DEPRECATED', recommended: false, decklists: [] },
      { title: 'RogSi', commanders: ['Rograkh, Son of Rohgahh', 'Silas Renn, Seeker Adept'], section: 'COMPETITIVE', recommended: true, decklists: [] },
      { title: 'Kinnan', commanders: ['Kinnan, Bonder Prodigy'], section: 'BREW', recommended: false, decklists: [] },
    ],
  };
  assert.deepEqual(cedhEntriesFor(refs, ['Silas Renn, Seeker Adept']).map((entry) => entry.title), ['RogSi']);
  assert.deepEqual(
    cedhEntriesFor(refs, ['Kinnan, Bonder Prodigy', 'Edric, Spymaster of Trest']).map((entry) => entry.title),
    ['Edric Turns', 'Kinnan'],
  );
  assert.deepEqual(cedhEntriesFor(refs, ['No Such Commander']), []);
  assert.deepEqual(cedhEntriesFor(refs, []), []);
});

test('referenceCoverage counts matched decks by source and keeps missing refs unknown', () => {
  const refs = {
    fetched_at: '2026-11-16T22:41:38.873Z',
    decks: [
      { source: 'precons', commanders: ["Alexander, Ship's Fool"] },
      { source: 'pfirpfel', commanders: ["Alexander, Ship's Fool"] },
      { source: 'precons', commanders: ['Other Commander'] },
    ],
  };
  const known = referenceCoverage(refs, ["Alexander, Ship's Fool"]);
  assert.equal(known.known, true);
  assert.equal(known.count, 2);
  assert.deepEqual(known.sources, [
    { source: 'pfirpfel', count: 1 },
    { source: 'precons', count: 1 },
  ]);
  assert.equal(known.fetched_at, '2026-11-16T22:41:38.873Z');
  const zero = referenceCoverage(refs, ['No Such Commander']);
  assert.equal(zero.known, true);
  assert.equal(zero.count, 0);
  assert.deepEqual(zero.sources, []);
  const missing = referenceCoverage(null, ["Alexander, Ship's Fool"]);
  assert.deepEqual(missing, { known: false, count: null, sources: null, fetched_at: null });
});

test('Forge precon parsing and MTGJSON dedupe', async () => {
  const { parseForgePrecon, dedupeForgePrecons } = await import('../lib/refs.mjs');
  const p = parseForgePrecon('[metadata]\nName=Pair\n[commander]\n1 Alpha+|SET|1\n1 Beta|SET|2\n[Main]\n2 Card|SET|3', 'pair.dck');
  assert.equal(p.name, 'Pair');
  assert.deepEqual(p.commanders, ['Alpha', 'Beta']);
  assert.deepEqual(p.cards, [{ name: 'Card', quantity: 2 }]);
  const d = dedupeForgePrecons([{ ...p }], [{ name: 'Pair', commanders: ['Beta', 'Alpha'] }]);
  assert.equal(d.skipped, 1);
});

test('normalizeName matches blank-name cards typed with any number of underscores', () => {
  assert.equal(normalizeName('________ Goblin'), normalizeName('_____ Goblin'));
  assert.equal(normalizeName(' Sol Ring '), 'sol ring');
});
