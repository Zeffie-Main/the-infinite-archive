// #2105: cards whose mana cannot work in the deck are never picked by the builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDecks } from '../lib/deck-builder.mjs';
import { deadManaReason } from '../lib/mana-sources.mjs';

let seq = 0;
function card(name, {
  type = 'Sorcery',
  cost = '{1}{G}',
  cmc = 2,
  text = '',
  colors = ['G'],
  identity = ['G'],
  price = '1.00',
  produced = [],
  legalities = { commander: 'legal' },
} = {}) {
  seq += 1;
  return {
    oracle_id: `dead-mana-test-${seq}`,
    name,
    mana_cost: cost,
    cmc,
    type_line: type,
    oracle_text: text,
    colors,
    color_identity: identity,
    keywords: [],
    legalities,
    game_changer: false,
    prices: { usd: price },
    produced_mana: produced,
    set: 'TST',
    released_at: '2021-01-01',
    faces: [],
  };
}

const G = new Set(['G']);
const terrian = card('Terrian, World Tyrant', {
  type: 'Legendary Creature — Dinosaur Ooze',
  cost: '{2}{G}{G}{G}',
  cmc: 5,
  text: '',
  colors: ['G'],
  identity: ['G'],
});
const moleculeMan = card('Molecule Man', {
  type: 'Legendary Creature — Human Villain',
  cost: '{6}',
  cmc: 6,
  text: 'Nonland cards in your hand have miracle {0}. (You may cast a card for its miracle cost when you draw it if it\'s the first card you drew this turn.)',
  colors: [],
  identity: [],
});

test('#2105 rule A: a {C} cost needs a colorless plan, unless the commander or hybrid does not', () => {
  // Real Oracle text: Thought-Knot Seer asks for exact {C}; Ulalek's cost is all hybrid {C/color}.
  const thoughtKnot = card('Thought-Knot Seer', {
    type: 'Creature — Eldrazi',
    cost: '{3}{C}',
    cmc: 4,
    text: 'When Thought-Knot Seer enters, target opponent reveals their hand. You choose a nonland card from it and exile that card. When Thought-Knot Seer leaves the battlefield, target opponent draws a card.',
    colors: [],
    identity: [],
  });
  assert.equal(deadManaReason(thoughtKnot, { identity: G, commanders: [terrian] }),
    'needs colorless mana this deck does not plan for');
  const wowzer = card('Wowzer, the Aspirational', {
    type: 'Legendary Snow Creature — Wurm',
    cost: '{C}{W}{U}{B}{R}{G}{S}',
    cmc: 7,
    text: "Whenever Wowzer, the Aspirational attacks, if you have an {E}, control a Blood, a Clue, a Food, a Map, a Powerstone, and a Treasure, are the monarch, and have the city's blessing and the initiative, you win the game.",
    colors: ['W', 'U', 'B', 'R', 'G'],
    identity: ['W', 'U', 'B', 'R', 'G'],
  });
  assert.equal(deadManaReason(thoughtKnot, { identity: new Set(['W', 'U', 'B', 'R', 'G']), commanders: [wowzer] }), null);
  const ulalek = card('Ulalek, Fused Atrocity', {
    type: 'Legendary Creature — Eldrazi',
    cost: '{C/W}{C/U}{C/B}{C/R}{C/G}',
    cmc: 5,
    text: 'Devoid (This card has no color.)\nWhenever you cast an Eldrazi spell, you may pay {C}{C}. If you do, copy all spells you control, then copy all other activated and triggered abilities you control. You may choose new targets for the copies. (Mana abilities can\'t be copied.)',
    colors: [],
    identity: ['W', 'U', 'B', 'R', 'G'],
  });
  const sliverLegion = card('Sliver Legion', {
    type: 'Legendary Creature — Sliver',
    cost: '{W}{U}{B}{R}{G}',
    cmc: 5,
    text: 'All Sliver creatures get +1/+1 for each other Sliver on the battlefield.',
    colors: ['W', 'U', 'B', 'R', 'G'],
    identity: ['W', 'U', 'B', 'R', 'G'],
  });
  assert.equal(deadManaReason(ulalek, { identity: new Set(['W', 'U', 'B', 'R', 'G']), commanders: [sliverLegion] }), null);
});

test('#2105 rule B: a colorless commander gets nothing from commander-identity mana', () => {
  const empty = new Set();
  const sphere = card("Commander's Sphere", {
    type: 'Artifact',
    cost: '{3}',
    cmc: 3,
    text: "{T}: Add one mana of any color in your commander's color identity.\nSacrifice this artifact: Draw a card.",
    colors: [],
    identity: [],
  });
  const tower = card('Command Tower', {
    type: 'Land',
    cost: '',
    cmc: 0,
    text: "{T}: Add one mana of any color in your commander's color identity.",
    colors: [],
    identity: [],
  });
  assert.equal(deadManaReason(sphere, { identity: empty, commanders: [moleculeMan] }),
    'makes no mana under a colorless commander');
  assert.equal(deadManaReason(tower, { identity: empty, commanders: [moleculeMan] }),
    'makes no mana under a colorless commander');
  assert.equal(deadManaReason(sphere, { identity: G, commanders: [terrian] }), null);
  assert.equal(deadManaReason(tower, { identity: G, commanders: [terrian] }), null);
  const opalPalace = card('Opal Palace', {
    type: 'Land',
    cost: '',
    cmc: 0,
    text: "{T}: Add {C}.\n{1}, {T}: Add one mana of any color in your commander's color identity. If you spend this mana to cast your commander, it enters with a number of additional +1/+1 counters on it equal to the number of times it's been cast from the command zone this game.",
    colors: [],
    identity: [],
    produced: ['W', 'U', 'B', 'R', 'G'],
  });
  assert.equal(deadManaReason(opalPalace, { identity: empty, commanders: [moleculeMan] }), null);
});

test('#2105 rule C: narrow restricted mana in a rock with no matching payoff is dead', () => {
  const altar = card('Altar of the Lost', {
    type: 'Artifact',
    cost: '{3}',
    cmc: 3,
    text: '{T}: Add two mana in any combination of colors. Spend this mana only to cast spells with flashback from a graveyard.',
    colors: [],
    identity: [],
    produced: ['W', 'U', 'B', 'R', 'G'],
  });
  assert.equal(deadManaReason(altar, { identity: G, commanders: [terrian] }),
    'its mana can only be spent on something this deck is not about');
  const lier = card('Lier, Disciple of the Drowned', {
    type: 'Legendary Creature — Human Wizard',
    cost: '{3}{U}{U}',
    cmc: 5,
    text: "Spells can't be countered.\nEach instant and sorcery card in your graveyard has flashback. The flashback cost is equal to that card's mana cost.",
    colors: ['U'],
    identity: ['U'],
  });
  assert.equal(deadManaReason(altar, { identity: new Set(['U']), commanders: [lier] }), null);
  const herdHeirloom = card('Herd Heirloom', {
    type: 'Artifact',
    cost: '{1}{G}',
    cmc: 2,
    text: '{T}: Add one mana of any color. Spend this mana only to cast a creature spell.\n{T}: Until end of turn, target creature you control with power 4 or greater gains trample and "Whenever this creature deals combat damage to a player, draw a card."',
    colors: [],
    identity: ['G'],
    produced: ['W', 'U', 'B', 'R', 'G'],
  });
  assert.equal(deadManaReason(herdHeirloom, { identity: G, commanders: [terrian] }), null);
});

test('#2105 rule D: searching only for basic types outside the identity is dead', () => {
  const farseek = card('Farseek', {
    type: 'Sorcery',
    cost: '{1}{G}',
    cmc: 2,
    text: 'Search your library for a Plains, Island, Swamp, or Mountain card, put it onto the battlefield tapped, then shuffle.',
    colors: ['G'],
    identity: ['G'],
  });
  assert.equal(deadManaReason(farseek, { identity: G, commanders: [terrian] }),
    'searches for basic land types this deck cannot run');
  const jasmineBoreal = card('Jasmine Boreal', {
    type: 'Legendary Creature — Human',
    cost: '{3}{G}{W}',
    cmc: 5,
    text: '',
    colors: ['G', 'W'],
    identity: ['G', 'W'],
  });
  assert.equal(deadManaReason(farseek, { identity: new Set(['G', 'W']), commanders: [jasmineBoreal] }), null);
  const rampantGrowth = card('Rampant Growth', {
    type: 'Sorcery',
    cost: '{1}{G}',
    cmc: 2,
    text: 'Search your library for a basic land card, put that card onto the battlefield tapped, then shuffle.',
    colors: ['G'],
    identity: ['G'],
  });
  assert.equal(deadManaReason(rampantGrowth, { identity: G, commanders: [terrian] }), null);
});

test('#2308 a mana rock gated on a creature type is dead unless the deck names it', () => {
  const moxJasper = card('Mox Jasper', {
    type: 'Legendary Artifact',
    cost: '{0}',
    cmc: 0,
    text: '{T}: Add one mana of any color. Activate only if you control a Dragon.',
    colors: [],
    identity: [],
  });
  const dragonCommander = card('Dragon Commander', {
    type: 'Legendary Creature — Elder Dragon',
    cost: '{3}{R}{R}',
    cmc: 5,
    text: '',
    colors: ['R'],
    identity: ['R'],
  });
  const dragonLord = card('Dragon Lord', {
    type: 'Legendary Creature — Human Warrior',
    cost: '{2}{R}',
    cmc: 3,
    text: 'Dragons you control get +1/+1.',
    colors: ['R'],
    identity: ['R'],
  });
  const reason = "only makes mana with a Dragon, and this deck isn't about them";
  assert.equal(deadManaReason(moxJasper, { identity: G, commanders: [terrian] }), reason);
  assert.equal(deadManaReason(moxJasper, { identity: G, commanders: [terrian], theme: 'dragons' }), null);
  assert.equal(deadManaReason(moxJasper, { identity: G, commanders: [terrian], theme: 'dragon' }), null);
  assert.equal(deadManaReason(moxJasper, { identity: G, commanders: [dragonCommander] }), null);
  assert.equal(deadManaReason(moxJasper, { identity: G, commanders: [dragonLord] }), null);
});

test('#2308 other restricted mana rocks and Spire of Industry keep their current result', () => {
  const moxOpal = card('Mox Opal', {
    type: 'Legendary Artifact',
    cost: '{0}',
    cmc: 0,
    text: 'Metalcraft — {T}: Add one mana of any color. Activate only if you control three or more artifacts.',
    colors: [],
    identity: [],
  });
  const moxAmber = card('Mox Amber', {
    type: 'Legendary Artifact',
    cost: '{0}',
    cmc: 0,
    text: '{T}: Add one mana of any color among legendary creatures and planeswalkers you control.',
    colors: [],
    identity: [],
  });
  const spire = card('Spire of Industry', {
    type: 'Land',
    cost: '',
    cmc: 0,
    text: '{T}: Add {C}.\n{T}, Pay 1 life: Add one mana of any color. Activate only if you control an artifact.',
    colors: [],
    identity: [],
  });
  assert.equal(deadManaReason(moxOpal, { identity: G, commanders: [terrian] }), null);
  assert.equal(deadManaReason(moxAmber, { identity: G, commanders: [terrian] }), null);
  assert.equal(deadManaReason(spire, { identity: G, commanders: [terrian] }), null);
});

test('#2308 a Dragon-gated artifact with another useful ability is not dead', () => {
  const rock = card('Dragon Rock', {
    type: 'Artifact',
    cost: '{2}',
    cmc: 2,
    text: '{T}: Add one mana of any color. Activate only if you control a Dragon.\n{2}, {T}: Draw a card.',
    colors: [],
    identity: [],
  });
  assert.equal(deadManaReason(rock, { identity: G, commanders: [terrian] }), null);
});

test('#2189 an off-colour Medallion is dead, an in-colour one and a Monument are not', () => {
  const medallion = (name, text) => card(name, {
    type: 'Artifact',
    cost: '{2}',
    cmc: 2,
    text,
    colors: [],
    identity: [],
  });
  const medallions = [
    ['white', medallion('Pearl Medallion', 'White spells you cast cost {1} less to cast.')],
    ['blue', medallion('Sapphire Medallion', 'Blue spells you cast cost {1} less to cast.')],
    ['black', medallion('Jet Medallion', 'Black spells you cast cost {1} less to cast.')],
    ['red', medallion('Ruby Medallion', 'Red spells you cast cost {1} less to cast.')],
    ['green', medallion('Emerald Medallion', 'Green spells you cast cost {1} less to cast.')],
  ];
  const sapphire = medallions[1][1];
  const emerald = medallions[4][1];
  assert.equal(deadManaReason(sapphire, { identity: G, commanders: [terrian] }),
    "only makes blue spells cheaper, and this deck can't play any");
  assert.equal(deadManaReason(emerald, { identity: G, commanders: [terrian] }), null);
  for (const [colour, entry] of medallions) {
    assert.equal(deadManaReason(entry, { identity: new Set(), commanders: [moleculeMan] }),
      `only makes ${colour} spells cheaper, and this deck can't play any`);
  }
  const monument = card("Kefnet's Monument", {
    type: 'Legendary Artifact',
    cost: '{3}',
    cmc: 3,
    text: "Blue creature spells you cast cost {1} less to cast.\nWhenever you cast a creature spell, target creature an opponent controls doesn't untap during its controller's next untap step.",
    colors: [],
    identity: [],
  });
  assert.equal(deadManaReason(monument, { identity: G, commanders: [terrian] }), null);
});

test('#2392 a Familiar is dead only when the deck has neither of its two colours', () => {
  const familiar = { name: 'Nightscape Familiar', type_line: 'Creature — Zombie', mana_cost: '{1}{B}', oracle_text: 'Blue spells and red spells you cast cost {1} less to cast.\n{1}{B}: Regenerate this creature.' };
  assert.equal(deadManaReason(familiar, { identity: new Set(['B']) }), "only makes blue and red spells cheaper, and this deck can't play any");
  assert.match(deadManaReason(familiar, { identity: new Set(['B', 'G']) }), /blue and red/);
  assert.equal(deadManaReason(familiar, { identity: new Set(['B', 'U']) }), null);
  assert.equal(deadManaReason(familiar, { identity: new Set(['B', 'R']) }), null);
});

test('#2189 builder never picks an off-colour Medallion, but keeps one the request protects', () => {
  const forest = card('Forest', {
    type: 'Basic Land — Forest',
    cost: '',
    cmc: undefined,
    text: '{T}: Add {G}.',
    colors: [],
    identity: ['G'],
    produced: ['G'],
  });
  const ramp = Array.from({ length: 9 }, (_, i) => card(`Green Ramp ${i + 1}`, {
    type: 'Artifact',
    cost: '{2}',
    cmc: 2,
    text: '{T}: Add {G}.',
    colors: [],
    identity: ['G'],
    produced: ['G'],
  }));
  const sapphire = card('Sapphire Medallion', {
    type: 'Artifact',
    cost: '{2}',
    cmc: 2,
    text: 'Blue spells you cast cost {1} less to cast.',
    colors: [],
    identity: [],
  });
  const filler = Array.from({ length: 70 }, (_, i) => card(`Green Spell ${i + 1}`, {
    type: 'Sorcery',
    cost: '{1}{G}',
    cmc: 2,
    text: 'Scry 1.',
    colors: ['G'],
    identity: ['G'],
  }));
  const cards = [terrian, forest, sapphire, ...ramp, ...filler];
  const request = (overrides = {}) => ({
    intent: 'build',
    commanders: ['Terrian, World Tyrant'],
    pool: { kind: 'any' },
    themes: {},
    complexity: {
      minLands: 37,
      maxLands: 38,
      maxNonlandAverageMv: 3.52,
      maxTappedLands: 8,
      maxGameChangers: 0,
    },
    seed: 7,
    ...overrides,
  });
  const picked = buildDecks(request(), { cards, maxEvaluations: 0 });
  for (const variant of picked.variants) {
    assert.ok(!variant.deck.main.some((entry) => entry.card.name === 'Sapphire Medallion'), `${variant.id}: picked dead Sapphire Medallion`);
  }
  assert.equal(picked.coverage.unreleased_excluded, 0, 'a dead card is not an unreleased card');
  const kept = buildDecks(request({ keep: ['Sapphire Medallion'] }), { cards, maxEvaluations: 0 });
  assert.ok(kept.variants.length > 0);
  for (const variant of kept.variants) {
    assert.ok(variant.deck.main.some((entry) => entry.card.name === 'Sapphire Medallion'), `${variant.id}: dropped kept Sapphire Medallion`);
    assert.ok(!variant.shortfalls.some((entry) => String(entry.message ?? entry.reason ?? '').includes('Sapphire Medallion')), `${variant.id}: failed kept Sapphire Medallion`);
    assert.ok(variant.validation.failed === 0, `${variant.id}: ${JSON.stringify(variant.validation.checks)}`);
  }
});

test('#2105 builder never picks a dead card, but keeps one the request protects', () => {
  const forest = card('Forest', {
    type: 'Basic Land — Forest',
    cost: '',
    cmc: undefined,
    text: '{T}: Add {G}.',
    colors: [],
    identity: ['G'],
    produced: ['G'],
  });
  const ramp = Array.from({ length: 9 }, (_, i) => card(`Green Ramp ${i + 1}`, {
    type: 'Artifact',
    cost: '{2}',
    cmc: 2,
    text: '{T}: Add {G}.',
    colors: [],
    identity: ['G'],
    produced: ['G'],
  }));
  const farseek = card('Farseek', {
    type: 'Sorcery',
    cost: '{1}{G}',
    cmc: 2,
    text: 'Search your library for a Plains, Island, Swamp, or Mountain card, put it onto the battlefield tapped, then shuffle.',
    colors: ['G'],
    identity: ['G'],
  });
  const filler = Array.from({ length: 70 }, (_, i) => card(`Green Spell ${i + 1}`, {
    type: 'Sorcery',
    cost: '{1}{G}',
    cmc: 2,
    text: 'Scry 1.',
    colors: ['G'],
    identity: ['G'],
  }));
  const cards = [terrian, forest, farseek, ...ramp, ...filler];
  const request = (overrides = {}) => ({
    intent: 'build',
    commanders: ['Terrian, World Tyrant'],
    pool: { kind: 'any' },
    themes: {},
    complexity: {
      minLands: 37,
      maxLands: 38,
      maxNonlandAverageMv: 3.52,
      maxTappedLands: 8,
      maxGameChangers: 0,
    },
    seed: 7,
    ...overrides,
  });
  const picked = buildDecks(request(), { cards, maxEvaluations: 0 });
  for (const variant of picked.variants) {
    assert.ok(!variant.deck.main.some((entry) => entry.card.name === 'Farseek'), `${variant.id}: picked dead Farseek`);
  }
  assert.equal(picked.coverage.unreleased_excluded, 0, 'a dead card is not an unreleased card');
  const kept = buildDecks(request({ keep: ['Farseek'] }), { cards, maxEvaluations: 0 });
  assert.ok(kept.variants.length > 0);
  for (const variant of kept.variants) {
    assert.ok(variant.deck.main.some((entry) => entry.card.name === 'Farseek'), `${variant.id}: dropped kept Farseek`);
    assert.ok(!variant.shortfalls.some((entry) => String(entry.message ?? entry.reason ?? '').includes('Farseek')), `${variant.id}: failed kept Farseek`);
    assert.ok(variant.validation.failed === 0, `${variant.id}: ${JSON.stringify(variant.validation.checks)}`);
  }
});
