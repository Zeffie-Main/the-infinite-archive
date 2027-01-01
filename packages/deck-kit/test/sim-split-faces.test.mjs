import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck, prepareSimulationDeck, assessSimulationFaces, parseManaCost } from '../lib/sim.mjs';

// Real-card fixtures quote the card data (node kit.mjs card "<name>"), 2026-11-17 snapshot.
// Mechanism fixtures use Synthetic names, so altered facts are never attributed to a real card.
const forest = { name: 'Forest', type_line: 'Basic Land — Forest', cmc: 0, mana_cost: null, produced_mana: ['G'], oracle_text: '{T}: Add {G}.' };
const mountain = { name: 'Mountain', type_line: 'Basic Land — Mountain', cmc: 0, mana_cost: null, produced_mana: ['R'], oracle_text: '{T}: Add {R}.' };
const split = (name, layout, cost, cmc, type, faces) => ({ oracle_id: `id-${name}`, name, layout, mana_cost: cost, cmc, type_line: type, faces });
const face = (name, mana_cost, type_line, oracle_text) => ({ name, mana_cost, type_line, oracle_text });
const FUSE = 'Fuse (You may cast one or both halves of this card from your hand.)';
const ROOM = '(You may cast either half. That door unlocks on the battlefield. As a sorcery, you may pay the mana cost of a locked door to unlock it.)';
const fireIce = split('Fire // Ice', 'split', '{1}{R} // {1}{U}', 4, 'Instant // Instant', [
  face('Fire', '{1}{R}', 'Instant', 'Fire deals 2 damage divided as you choose among one or two targets.'),
  face('Ice', '{1}{U}', 'Instant', 'Tap target permanent.\nDraw a card.')]);
const turnBurn = split('Turn // Burn', 'split', '{2}{U} // {1}{R}', 5, 'Instant // Instant', [
  face('Turn', '{2}{U}', 'Instant', `Until end of turn, target creature loses all abilities and becomes a red Weird with base power and toughness 0/1.\n${FUSE}`),
  face('Burn', '{1}{R}', 'Instant', `Burn deals 2 damage to any target.\n${FUSE}`)]);
const heavenEarth = split('Heaven // Earth', 'split', '{X}{G} // {X}{R}{R}', 3, 'Instant // Sorcery', [
  face('Heaven', '{X}{G}', 'Instant', 'Heaven deals X damage to each creature with flying.'),
  face('Earth', '{X}{R}{R}', 'Sorcery', 'Aftermath (Cast this spell only from your graveyard. Then exile it.)\nEarth deals X damage to each creature without flying.')]);
const roadRuin = split('Road // Ruin', 'split', '{2}{G} // {1}{R}{R}', 6, 'Instant // Sorcery', [
  face('Road', '{2}{G}', 'Instant', 'Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.'),
  face('Ruin', '{1}{R}{R}', 'Sorcery', 'Aftermath (Cast this spell only from your graveyard. Then exile it.)\nRuin deals damage to target creature equal to the number of lands you control.')]);
const crampedVents = split('Cramped Vents // Access Maze', 'split', '{3}{B} // {5}{B}{B}', 11, 'Enchantment — Room // Enchantment — Room', [
  face('Cramped Vents', '{3}{B}', 'Enchantment — Room', `When you unlock this door, this Room deals 6 damage to target creature an opponent controls. You gain life equal to the excess damage dealt this way.\n${ROOM}`),
  face('Access Maze', '{5}{B}{B}', 'Enchantment — Room', `Once during each of your turns, you may cast a spell from your hand by paying life equal to its mana value rather than paying its mana cost.\n${ROOM}`)]);
const gym = split('Moldering Gym // Weight Room', 'split', '{2}{G} // {5}{G}', 9, 'Enchantment — Room // Enchantment — Room', [
  face('Moldering Gym', '{2}{G}', 'Enchantment — Room', `When you unlock this door, search your library for a basic land card, put it onto the battlefield tapped, then shuffle.\n${ROOM}`),
  face('Weight Room', '{5}{G}', 'Enchantment — Room', `When you unlock this door, manifest dread, then put three +1/+1 counters on that creature.\n${ROOM}`)]);

const deck = (card, lands = [[forest, 12]]) => { const main = [...lands.map(([c, quantity]) => ({ card: c, quantity })), { card, quantity: 1 }]; return { main, entries: main, commanders: [], unknown: [] }; };
const run = (card, opts = {}, lands) => simulateDeck(deck(card, lands), { games: 1, seed: 0, turns: 10, keepRule: () => true, cardCastability: true, ...opts });
const row = (result, name) => result.cardCastability.cards.find(c => c.name === name);
const faces = (result, name, turn) => row(result, name).byTurn[turn].faces;

test('ordinary split offers each half at its own printed cost, never the joined string', () => {
  const prepared = prepareSimulationDeck(deck(fireIce));
  const view = prepared.deck.main[1].card;
  assert.deepEqual([view.face_name, view.mana_cost, view.cmc, view.type_line], ['Fire', '{1}{R}', 2, 'Instant']);
  assert.deepEqual([view.split.back.face_name, view.split.back.mana_cost, view.split.back.cmc], ['Ice', '{1}{U}', 2]);
  assert.equal(view.split.fuse, undefined);
  assert.equal(fireIce.mana_cost, '{1}{R} // {1}{U}', 'the source card is not mutated');
  assert.deepEqual(prepared.modelProjection.splits.map(({ kind, front_name, back_name }) => [kind, front_name, back_name]), [['split', 'Fire', 'Ice']]);
  assert.match(prepared.modelProjection.split_policy, /Aftermath half is castable only from the graveyard/);
  assert.equal(prepared.modelProjection.skipped.length, 0);
  assert.equal(assessSimulationFaces(deck(fireIce)).limits.length, 0);
  assert.ok(run(fireIce).approximations.some(line => /verified split-layout cards/.test(line)));
  const r = run(fireIce, {}, [[mountain, 12]]);
  const offered = new Set(Object.keys(row(r, 'Fire // Ice').byTurn).flatMap(turn => faces(r, 'Fire // Ice', turn)));
  assert.deepEqual([...offered], ['Fire'], 'Ice needs blue, which the deck never makes');
});

test('Fuse adds one explicit candidate at the sum of both costs', () => {
  const view = prepareSimulationDeck(deck(turnBurn)).deck.main[1].card;
  assert.equal(view.split.kind, 'fuse');
  const fuse = view.split.fuse;
  assert.equal(fuse.mana_cost, '{2}{U}{1}{R}');
  assert.equal(fuse.cmc, 5);
  assert.deepEqual(parseManaCost(fuse.mana_cost), { generic: 3, hard: ['U', 'R'], hybrids: [] });
  assert.ok(!fuse.mana_cost.includes('//'));
  const island = { ...forest, name: 'Island', produced_mana: ['U'], type_line: 'Basic Land — Island', oracle_text: '{T}: Add {U}.' };
  // Seed 4 draws the card on turn 5, the first turn with five lands, so all three candidates are payable at once.
  const r = run(turnBurn, { seed: 4 }, [[island, 15], [mountain, 15]]);
  const offered = turn => faces(r, 'Turn // Burn', turn);
  assert.deepEqual(offered(5), ['Turn', 'Burn', 'Turn + Burn']);
  for (const turn of [1, 2, 3, 4]) assert.ok(!offered(turn).includes('Turn + Burn'), `turn ${turn}`);
});

test('an Aftermath half is castable only from the graveyard, then the card is exiled', () => {
  const view = prepareSimulationDeck(deck(roadRuin)).deck.main[1].card;
  assert.equal(view.split.kind, 'aftermath');
  // Seed 1: Road, a ramp front half, is cast from hand on turn 3.
  const r = run(roadRuin, { seed: 1, turns: 12 }, [[forest, 9], [mountain, 9]]);
  const road = turn => faces(r, 'Road // Ruin', turn);
  for (const turn of [1, 2]) assert.deepEqual(road(turn), [], `nothing payable on turn ${turn}`);
  assert.deepEqual(road(3), ['Road'], 'Ruin is not offered from hand, even with the front half in hand');
  assert.equal(row(r, 'Road // Ruin').byTurn[3].cast.count, 1);
  for (const turn of [4, 5, 6, 12]) assert.deepEqual(road(turn), ['Ruin'], `only the aftermath half is offered from the graveyard (turn ${turn})`);
  assert.equal(r.manaAvailable[4].median, 5, 'Road fetched one basic; Ruin has no effect here');
});

test('an Aftermath ramp half casts from the graveyard once, then the card is exiled', () => {
  // Mechanism fixture, not a printed card: a real Aftermath marker and Road text on the aftermath half, so the exile shows.
  const aftermathRamp = split('Synthetic Heaven // Synthetic Road', 'split', '{X}{G} // {2}{G}', 3, 'Instant // Sorcery', [
    { ...heavenEarth.faces[0], name: 'Synthetic Heaven' },
    face('Synthetic Road', '{2}{G}', 'Sorcery', `Aftermath (Cast this spell only from your graveyard. Then exile it.)\n${roadRuin.faces[0].oracle_text}`)]);
  const r = run(aftermathRamp, { seed: 1, turns: 12 }, [[forest, 18]]);
  const card = turn => faces(r, 'Synthetic Heaven // Synthetic Road', turn);
  assert.deepEqual(card(1), ['Synthetic Heaven'], 'only the front half is offered from hand, and it is cast this turn');
  assert.deepEqual(card(2), [], 'the card is in the graveyard but the aftermath half costs three');
  assert.deepEqual(card(3), ['Synthetic Road'], 'offered from the graveyard');
  for (const turn of [4, 5, 8, 12]) assert.deepEqual(card(turn), [], `exiled after it resolved (turn ${turn})`);
  assert.equal(r.manaAvailable[4].median, 5);
  assert.equal(r.manaAvailable[5].median, 6, 'one fetch, not two');
});

test('a Room door cast leaves the other door as an unlock, not a second cast', () => {
  const view = prepareSimulationDeck(deck(gym)).deck.main[1].card;
  assert.equal(view.split.kind, 'room');
  const r = run(gym, { seed: 1 }, [[forest, 18]]);
  const cast = row(r, 'Moldering Gym // Weight Room').byTurn;
  assert.equal(cast[3].cast.count, 1);
  assert.equal(cast[10].cast.count, 1, 'one card, one cast');
  assert.deepEqual(faces(r, 'Moldering Gym // Weight Room', 4), [], 'the cast card is gone from hand; the unlock is not a cast opportunity');
  assert.equal(r.manaAvailable[4].median, 5, 'the Gym door ramped once');
  assert.equal(r.manaAvailable[8].median, 9, 'the Weight Room unlock has no ramp effect');
});

test('a locked Room door unlocks once at its own cost and is not offered again', () => {
  // Mechanism fixture, not a printed card: the real texts with the costs swapped, so the cheap door is not ramp.
  const swapped = {
    ...gym,
    name: 'Synthetic Weight Room // Synthetic Gym',
    mana_cost: '{2}{G} // {5}{G}',
    faces: [
      { ...gym.faces[1], name: 'Synthetic Weight Room', mana_cost: '{2}{G}' },
      { ...gym.faces[0], name: 'Synthetic Gym', mana_cost: '{5}{G}' },
    ],
  };
  const r = run(swapped, { seed: 1 }, [[forest, 18]]);
  assert.equal(row(r, 'Synthetic Weight Room // Synthetic Gym').byTurn[3].cast.count, 1, 'the cheap door is the one cast');
  assert.equal(row(r, 'Synthetic Weight Room // Synthetic Gym').byTurn[10].cast.count, 1, 'the unlock is not a second cast');
  assert.equal(r.manaAvailable[6].median, 6, 'six lands; the unlock resolves after the count');
  assert.equal(r.manaAvailable[7].median, 8, 'the unlock fetched one basic');
  assert.equal(r.manaAvailable[8].median, 9, 'no second unlock fetch');
});

test('incomplete or contradictory split faces stay unsupported with a named limit', () => {
  // Mechanism fixtures, not printed cards: Synthetic names on deliberately altered faces.
  const noCost = {
    ...fireIce,
    name: 'Synthetic Fire // Synthetic Ice',
    faces: [
      { ...fireIce.faces[0], name: 'Synthetic Fire' },
      { ...fireIce.faces[1], name: 'Synthetic Ice', mana_cost: '' },
    ],
  };
  const oneFace = {
    ...fireIce,
    name: 'Synthetic Fire // Synthetic Ice (one face)',
    faces: [{ ...fireIce.faces[0], name: 'Synthetic Fire' }],
  };
  const mismatched = {
    ...fireIce,
    name: 'Synthetic Fire // Synthetic Ice (mismatched cost)',
    mana_cost: '{1}{R} // {3}{U}',
    faces: [
      { ...fireIce.faces[0], name: 'Synthetic Fire' },
      { ...fireIce.faces[1], name: 'Synthetic Ice' },
    ],
  };
  const halfFuse = {
    ...turnBurn,
    name: 'Synthetic Turn // Synthetic Burn',
    faces: [
      { ...turnBurn.faces[0], name: 'Synthetic Turn' },
      { ...turnBurn.faces[1], name: 'Synthetic Burn', oracle_text: 'Burn deals 2 damage to any target.' },
    ],
  };
  const aftermathFirst = {
    ...heavenEarth,
    name: 'Synthetic Earth // Synthetic Heaven',
    mana_cost: '{X}{R}{R} // {X}{G}',
    faces: [
      { ...heavenEarth.faces[1], name: 'Synthetic Earth' },
      { ...heavenEarth.faces[0], name: 'Synthetic Heaven' },
    ],
  };
  const oneRoom = {
    ...crampedVents,
    name: 'Synthetic Vents // Synthetic Maze',
    faces: [
      { ...crampedVents.faces[0], name: 'Synthetic Vents' },
      { ...crampedVents.faces[1], name: 'Synthetic Maze', type_line: 'Enchantment' },
    ],
  };
  for (const card of [noCost, oneFace, mismatched, halfFuse, aftermathFirst, oneRoom]) {
    const d = deck(card);
    const prepared = prepareSimulationDeck(d);
    assert.equal(prepared.modelProjection.splits, undefined, card.name);
    assert.equal(prepared.modelProjection.skipped[0].reason, 'split_face_unverified');
    assert.equal(prepared.deck.main[1].card.mana_cost, card.mana_cost);
    const limits = assessSimulationFaces(d).limits;
    assert.deepEqual(limits.map(limit => limit.kind), ['split_face_unverified']);
    assert.equal(row(run(card), card.name).status, 'unsupported');
  }
});

test('X costs and the other real split families keep their own kind', () => {
  assert.equal(prepareSimulationDeck(deck(heavenEarth)).deck.main[1].card.split.kind, 'aftermath');
  assert.equal(prepareSimulationDeck(deck(crampedVents)).deck.main[1].card.split.kind, 'room');
  assert.equal(assessSimulationFaces(deck(heavenEarth)).limits.length, 0);
  assert.equal(assessSimulationFaces(deck(crampedVents)).limits.length, 0);
});

test('a deck with no split-layout cards gains no keys, lines or limits', () => {
  const plain = { name: 'Plain Rock', oracle_id: 'rock', type_line: 'Artifact', mana_cost: '{2}', cmc: 2, oracle_text: '{T}: Add {G}.', produced_mana: ['G'] };
  const r = run(plain);
  assert.equal(r.modelProjection.splits, undefined);
  assert.equal(r.modelProjection.split_policy, undefined);
  assert.ok(!JSON.stringify(r.approximations).includes('split-layout'));
  assert.ok(!JSON.stringify(r.cardCastability.limits).includes('split-layout'));
});
