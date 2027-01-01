import test from 'node:test';
import assert from 'node:assert/strict';
import { cardFactsHash, draftCardProperties, reviewCardProperties } from '../lib/card-properties.mjs';
import { EFFECT_HOOKS, EFFECT_RULE_VERSION, loadReviewedEffects, validateEffectDocument,
  effectAbilities, seedCardEffects, compileCardEffects, buildEffectGraph } from '../lib/card-effects.mjs';

const corpus = loadReviewedEffects();
const cards = corpus.cards.map(row => row.facts);
const card = name => cards.find(row => row.name === name);
const clone = value => structuredClone(value);
const edges = graph => graph.edges.map(edge => [graph.nodes.find(node => node.id === edge.from).name,
  graph.nodes.find(node => node.id === edge.to).name, edge.hook]);

// Synthetic facts isolate face/mode/validation behavior; no real card rules invented here.
function fixture(oracle_text = 'Choose one —\n• Draw a card.\n• Create a token.') {
  const facts = { oracle_id: 'synthetic', name: 'Synthetic fixture', oracle_text, type_line: 'Sorcery', faces: null };
  const ability = effectAbilities(oracle_text)[0];
  const effect = { ...clone(corpus.cards[0].effects[0]), id: 'ability:0', ability_index: 0,
    evidence: { field: 'oracle_text', ability, clause: { ...ability } },
    ability: { kind: 'spell', cost: null, timing: null }, choices: [], conditions: [], outputs: [], roles: [], produces: [], consumes: [] };
  const row = { oracle_id: facts.oracle_id, name: facts.name, facts: clone(facts), facts_hash: cardFactsHash(facts), reviewed_hooks: [...EFFECT_HOOKS], coverage: 'partial', effects: [effect] };
  return { facts, document: { ...clone(corpus), cards: [row] }, row, effect };
}
function rehash(fixture) {
  fixture.row.facts = clone(fixture.facts);
  fixture.row.facts_hash = cardFactsHash(fixture.facts);
}

test('auditable corpus binds every record to an existing ability and the shared facts hash', () => {
  const original = clone(corpus), input = clone(cards);
  const review = compileCardEffects(cards, corpus);
  assert.equal(cards.length, 12);
  assert.equal(review.cards.flatMap(row => row.effects).length, 13);
  assert.equal(review.complete, false);
  assert.ok(review.cards.every(row => row.status === 'partial' && row.coverage === 'partial'));
  for (const row of corpus.cards) {
    assert.equal(row.facts_hash, cardFactsHash(row.facts));
    for (const effect of row.effects) {
      assert.equal(effect.review_state, 'reviewed');
      assert.equal(effect.confidence, 'reviewed');
      assert.match(effect.provenance.source, /Scryfall Oracle/);
      assert.equal(effect.evidence.clause.text, row.facts[effect.evidence.field].slice(effect.evidence.clause.start, effect.evidence.clause.end));
    }
  }
  assert.deepEqual(corpus, original);
  assert.deepEqual(cards, input);
});

test('four reviewed positive hooks produce only the expected conditional edges', () => {
  const graph = buildEffectGraph(cards, corpus);
  assert.deepEqual(edges(graph), [
    ['Kor Skyfisher', 'Vela the Night-Clad', 'leaves-play'],
    ['Aqueous Form', 'Ophidian', 'unblocked-attacker'],
    ['Dragon Fodder', 'Goblin Chieftain', 'creature-type'],
    ['Captain Lannery Storm', 'Captain Lannery Storm', 'treasure'],
  ]);
  assert.ok(graph.edges.every(edge => edge.conditions.length > 0 && edge.confidence === 'reviewed'
    && edge.evidence.producer.clause.text && edge.evidence.consumer.clause.text));
  assert.ok(graph.limits.some(limit => /not.*proof of a combo/.test(limit)));
  assert.ok(graph.limits.some(limit => /missing edge is unknown/.test(limit)));
});

test('reviewed negatives distinguish bounce/death, self/other, Goblin/Elf and Food/Treasure', () => {
  const negativePairs = [
    ['Kor Skyfisher', 'Blood Artist'], ['Tormented Soul', 'Ophidian'],
    ['Dragon Fodder', 'Elvish Archdruid'], ['Gilded Goose', 'Captain Lannery Storm'],
    ['Treasure Hunt', 'Captain Lannery Storm'],
  ];
  for (const pair of negativePairs) {
    const graph = buildEffectGraph(pair.map(card), corpus);
    assert.ok(graph.cards.every(row => row.effects.length > 0), pair.join(' / '));
    assert.ok(!edges(graph).some(([from, to]) => from === pair[0] && to === pair[1]), pair.join(' / '));
  }
  const goose = compileCardEffects([card('Gilded Goose')], corpus).cards[0].effects[0];
  assert.match(goose.evidence.clause.text, /Food token/);
  assert.deepEqual(goose.produces, []);
});

test('missing, empty and unsigned reviews never create graph edges or complete coverage', () => {
  for (const update of [{ cards: [] }, { reviewer: '' }, { reviewer: '   ' }, { date: '' }]) {
    const graph = buildEffectGraph(cards, { ...clone(corpus), ...update });
    assert.equal(graph.complete, false);
    assert.deepEqual(graph.edges, []);
    assert.ok(graph.cards.every(row => row.effects.length === 0 && row.coverage === 'unknown' && row.reviewed_hooks.length === 0));
  }
  const empty = buildEffectGraph([], corpus);
  assert.equal(empty.complete, false);
  assert.deepEqual(empty.nodes, []);
  assert.equal(empty.extra.length, 12);
  const missing = fixture().facts;
  const row = compileCardEffects([missing], corpus).cards[0];
  assert.equal(row.status, 'missing');
  assert.deepEqual(row.effects, []);
});

test('stale live facts are quarantined, while changes excluded by the existing hash stay current', () => {
  for (const change of [{ oracle_text: 'Changed Oracle.' }, { type_line: 'Artifact' }, { mana_cost: '{9}' }, { name: 'Renamed' }]) {
    const modified = cards.map(value => value.name === 'Kor Skyfisher' ? { ...value, ...change } : value);
    const graph = buildEffectGraph(modified, corpus);
    assert.equal(graph.cards[0].status, 'stale');
    assert.deepEqual(graph.cards[0].effects, []);
    assert.ok(!edges(graph).some(([from]) => from === 'Kor Skyfisher'));
  }
  const priceOnly = { ...cards[0], prices: { usd: '999' } };
  assert.equal(compileCardEffects([priceOnly], corpus).cards[0].status, 'partial');
});

test('unknown Oracle or face facts cannot pass even when the hash was signed', () => {
  for (const field of ['oracle_text', 'type_line']) {
    const f = fixture(); f.facts[field] = null; rehash(f);
    const review = compileCardEffects([f.facts], f.document);
    assert.equal(review.cards[0].status, 'unknown_facts');
    assert.deepEqual(review.cards[0].effects, []);
  }
});

test('bounded parser seeds retain exact evidence but cannot become reviewed just by signing', () => {
  const empty = { ...clone(corpus), cards: [] };
  const review = compileCardEffects(cards, empty);
  assert.ok(review.cards.flatMap(row => row.seeds).length >= 4);
  for (const row of review.cards) for (const seed of row.seeds) {
    assert.equal(seed.review_state, 'seed'); assert.equal(seed.confidence, 'unreviewed');
    assert.equal(seed.provenance.method, 'parser');
    assert.equal(seed.evidence.clause.text, card(row.name).oracle_text.slice(seed.evidence.clause.start, seed.evidence.clause.end));
  }
  assert.deepEqual(buildEffectGraph(cards, empty).edges, []);
  const onlySeeds = clone(corpus);
  for (const row of onlySeeds.cards) row.effects = seedCardEffects(row.facts);
  assert.deepEqual(buildEffectGraph(cards, onlySeeds).edges, []);
  assert.ok(compileCardEffects(cards, onlySeeds).cards.every(row => row.status === 'partial'));
  const promoted = clone(onlySeeds);
  promoted.cards[0].effects[0].review_state = 'reviewed';
  promoted.cards[0].effects[0].confidence = 'reviewed';
  assert.throws(() => compileCardEffects(cards, promoted), /provenance/);
  for (const oracle_text of ['This creature can be blocked.', 'Whenever you sacrifice a Food, draw a card.', "Enchanted creature can't block."]) {
    assert.deepEqual(seedCardEffects({ oracle_text }), []);
  }
});

test('fabricated evidence, wrong ability indexes and impossible modes are rejected', () => {
  const mutations = [
    f => { f.effect.ability_index = 8; },
    f => { f.effect.evidence.ability.text = f.effect.evidence.ability.text.replace('Draw', 'Fake'); f.effect.evidence.clause.text = f.effect.evidence.ability.text; },
    f => { f.effect.evidence.ability.start++; f.effect.evidence.ability.end++; f.effect.evidence.clause.start++; f.effect.evidence.clause.end++; },
    f => { f.effect.evidence.clause = { start: 999, end: 1000, text: 'X' }; },
    f => { f.effect.face = 0; },
    f => { f.effect.mode_index = 4; },
    f => { f.effect.mode_index = 0; }, // Whole ability cannot masquerade as its first mode.
  ];
  for (const mutate of mutations) {
    const f = fixture(); mutate(f);
    assert.throws(() => compileCardEffects([f.facts], f.document), /invalid card effects/);
  }
});

test('valid mode evidence belongs to the indexed bullet in its exact parent ability', () => {
  const f = fixture();
  const clause = '• Draw a card.', start = f.facts.oracle_text.indexOf(clause);
  f.effect.mode_index = 0; f.effect.choices = ['Choose the draw mode.'];
  f.effect.evidence.clause = { start, end: start + clause.length, text: clause };
  assert.equal(compileCardEffects([f.facts], f.document).cards[0].effects[0].mode_index, 0);
  f.effect.mode_index = 1;
  assert.throws(() => compileCardEffects([f.facts], f.document), /mode evidence/);
});

test('multi-face evidence must name the exact face and cannot borrow the front or aggregate text', () => {
  const f = fixture('Draw a card.');
  f.facts.faces = [{ name: 'Front', oracle_text: 'Draw a card.', type_line: 'Sorcery' },
    { name: 'Back', oracle_text: 'Create a token.', type_line: 'Sorcery' }];
  rehash(f);
  assert.throws(() => compileCardEffects([f.facts], f.document), /face/);
  f.effect.face = 0;
  assert.equal(compileCardEffects([f.facts], f.document).cards[0].effects.length, 1);
  f.effect.face = 1;
  assert.throws(() => compileCardEffects([f.facts], f.document), /ability evidence/);
  f.effect.face = 2;
  assert.throws(() => compileCardEffects([f.facts], f.document), /face/);
  f.facts.faces[0].oracle_text = 'Changed front.'; rehash(f); f.effect.face = 0;
  assert.throws(() => compileCardEffects([f.facts], f.document), /ability evidence/);
});

test('complete coverage requires full evidence for every ability and the type line', () => {
  const f = fixture('Draw a card.'); f.row.coverage = 'complete';
  assert.throws(() => compileCardEffects([f.facts], f.document), /incomplete ability coverage/);
  const type = { start: 0, end: f.facts.type_line.length, text: f.facts.type_line };
  f.row.effects.push({ ...clone(f.effect), id: 'characteristic', ability: { kind: 'characteristic', cost: null, timing: null },
    evidence: { field: 'type_line', ability: type, clause: { ...type } } });
  assert.equal(compileCardEffects([f.facts], f.document).complete, true);
  f.row.reviewed_hooks.pop();
  assert.throws(() => compileCardEffects([f.facts], f.document), /all hooks/);
});

test('malformed schema, provenance, identity, hook direction and unknown fields fail closed', () => {
  const mutations = [
    d => { d.schema_version = 2; }, d => { d.rule_version = 'future'; }, d => { d.date = '2026-02-30'; },
    d => { d.cards[0].facts_hash = 'bad'; }, d => { d.cards[0].facts_hash = '0'.repeat(64); },
    d => { d.cards[0].facts.oracle_text = 'Forged snapshot'; }, d => { d.cards.push(clone(d.cards[0])); },
    d => { d.cards[0].effects.push(clone(d.cards[0].effects[0])); },
    d => { d.cards[0].effects[0].provenance.rule_version = 'old'; },
    d => { d.cards[0].effects[0].confidence = 'certain'; }, d => { d.cards[0].effects[0].review_state = 'approved'; },
    d => { d.cards[0].effects[0].roles = ['infinite']; }, d => { d.cards[0].effects[0].conditions = 'when cast'; },
    d => { d.cards[0].effects[0].outputs = [{ kind: 'damage' }]; },
    d => { d.cards[0].effects[0].produces = [{ kind: 'treasure', value: 'sacrificed' }]; },
    d => { d.cards[0].effects[0].consumes = [{ kind: 'unblocked-attacker', value: 'grant' }]; },
    d => { d.cards[0].effects[0].produces = [{ kind: 'unknown', value: 'x' }]; },
    d => { d.cards[0].effects[0].produces = [{ kind: 'creature-type', value: '*' }]; },
    d => { d.cards[0].reviewed_hooks = []; }, d => { d.cards[0].effects[0].evidence.field = 'name'; },
    d => { d.cards[0].effects[0].ability.kind = 'invented'; },
    d => { d.cards[0].effects[0].mode_index = -1; }, d => { d.cards[0].effects[0].mystery = true; },
  ];
  for (const mutate of mutations) {
    const document = clone(corpus); mutate(document);
    assert.throws(() => validateEffectDocument(document), /invalid card effects/);
  }
  assert.throws(() => compileCardEffects([cards[0], cards[0]], corpus), /unique Oracle/);
  assert.equal(corpus.rule_version, EFFECT_RULE_VERSION);
});

test('returned records and graph evidence do not alias the curated store', () => {
  const document = clone(corpus), before = clone(document);
  const graph = buildEffectGraph(cards, document);
  graph.cards[0].effects[0].conditions.push('Mutated');
  graph.edges[0].evidence.producer.clause.text = 'Mutated';
  assert.deepEqual(document, before);
});

test('existing card-properties review remains independent and compatible', () => {
  const deck = { commanders: [], main: [{ card: cards[0], quantity: 1 }], unknown: [] };
  const properties = { ...draftCardProperties(deck), reviewer: 'Test reviewer', date: '2026-11-15' };
  const before = reviewCardProperties(deck, properties);
  buildEffectGraph(cards, corpus);
  assert.deepEqual(reviewCardProperties(deck, properties), before);
  assert.equal(before.complete, true);
});
