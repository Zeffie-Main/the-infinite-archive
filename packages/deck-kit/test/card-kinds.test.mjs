import test from 'node:test';
import assert from 'node:assert/strict';
import { CARD_KINDS } from '../lib/card-kinds.mjs';

const card = (name, type_line, oracle_text) => ({ name, type_line, oracle_text, faces: null });

const COUNTERSPELLS = [
  card('Counterspell', 'Instant', 'Counter target spell.'),
  card('Fierce Guardianship', 'Instant', 'If you control a commander, you may cast this spell without paying its mana cost.\nCounter target noncreature spell.'),
  card('Mana Drain', 'Instant', "Counter target spell. At the beginning of your next main phase, add an amount of {C} equal to that spell's mana value."),
];
const COUNTERSPELLS_NEAR = [
  card('Counterbalance', 'Enchantment', 'Whenever an opponent casts a spell, you may reveal the top card of your library. If you do, counter that spell if it has the same mana value as the revealed card.'),
  card('Void Mirror', 'Artifact', 'Whenever a player casts a spell, if no colored mana was spent to cast it, counter that spell.'),
  card('Trickbind', 'Instant', "Split second (As long as this spell is on the stack, players can't cast spells or activate abilities that aren't mana abilities.)\nCounter target activated or triggered ability. If a permanent's ability is countered this way, activated abilities of that permanent can't be activated this turn. (Mana abilities can't be targeted.)"),
];
const MANA_ROCKS = [
  card('Sol Ring', 'Artifact', '{T}: Add {C}{C}.'),
  card('Arcane Signet', 'Artifact', "{T}: Add one mana of any color in your commander's color identity."),
  card('Mind Stone', 'Artifact', '{T}: Add {C}.\n{1}, {T}, Sacrifice this artifact: Draw a card.'),
];
const MANA_ROCKS_NEAR = [
  card('Guidelight Optimizer', 'Artifact Creature — Robot', '{T}: Add {U}. Spend this mana only to cast an artifact spell or activate an ability.'),
  card('Beamtown Beatstick', 'Artifact — Equipment', "Equipped creature gets +1/+0 and has menace. (It can't be blocked except by two or more creatures.)\nWhenever equipped creature deals combat damage to a player or battle, create a Treasure token.\nEquip {2} ({2}: Attach to target creature you control. Equip only as a sorcery.)"),
  card('Caged Sun', 'Artifact', "As this artifact enters, choose a color.\nCreatures you control of the chosen color get +1/+1.\nWhenever a land's ability causes you to add one or more mana of the chosen color, add an additional one mana of that color."),
];
const SAC_OUTLETS = [
  card("Ashnod's Altar", 'Artifact', 'Sacrifice a creature: Add {C}{C}.'),
  card('Viscera Seer', 'Creature — Vampire Wizard', 'Sacrifice a creature: Scry 1. (Look at the top card of your library. You may put that card on the bottom.)'),
  card('Goblin Sledder', 'Creature — Goblin', 'Sacrifice a Goblin: Target creature gets +1/+1 until end of turn.'),
];
const SAC_OUTLETS_NEAR = [
  card('Professional Face-Breaker', 'Creature — Human Warrior', "Menace\nWhenever one or more creatures you control deal combat damage to a player, create a Treasure token.\nSacrifice a Treasure: Exile the top card of your library. You may play that card this turn."),
  card('Greta, Sweettooth Scourge', 'Legendary Creature — Human Warrior', "When Greta enters, create a Food token. (It's an artifact with \"{2}, {T}, Sacrifice this token: You gain 3 life.\")\n{G}, Sacrifice a Food: Put a +1/+1 counter on target creature. Activate only as a sorcery.\n{1}{B}, Sacrifice a Food: You draw a card and you lose 1 life."),
  card('Zuran Orb', 'Artifact', 'Sacrifice a land: You gain 2 life.'),
];

for (const [kind, hits, near] of [
  ['counterspells', COUNTERSPELLS, COUNTERSPELLS_NEAR],
  ['mana-rocks', MANA_ROCKS, MANA_ROCKS_NEAR],
  ['sac-outlets', SAC_OUTLETS, SAC_OUTLETS_NEAR],
]) {
  test(`#2391 ${kind} rule counts its three real cards and rejects three near misses`, () => {
    for (const entry of hits) assert.equal(CARD_KINDS[kind](entry), true, entry.name);
    for (const entry of near) assert.equal(CARD_KINDS[kind](entry), false, entry.name);
  });
}

test('#2391 sac outlets count named creature-type costs, never noncreature types or Sacrifice this', () => {
  const named = [
    card('Goblin Sledder', 'Creature — Goblin', 'Sacrifice a Goblin: Target creature gets +1/+1 until end of turn.'),
    card('Skirk Prospector', 'Creature — Goblin', 'Sacrifice a Goblin: Add {R}.'),
    card('Ravenous Baloth', 'Creature — Beast', 'Sacrifice a Beast: You gain 4 life.'),
  ];
  const notCosts = [
    card('Coral Reef', 'Enchantment', 'This enchantment enters with four polyp counters on it.\nSacrifice an Island: Put two polyp counters on this enchantment.'),
    card('Alquist Proft, Master Sleuth', 'Legendary Creature — Human Detective', 'Vigilance\nWhen Alquist Proft enters, investigate. (Create a Clue token. It\'s an artifact with "{2}, Sacrifice this token: Draw a card.")\n{X}{W}{U}{U}, {T}, Sacrifice a Clue: You draw X cards and gain X life.'),
    card('Crypt Creeper', 'Creature — Zombie', 'Sacrifice this creature: Exile target card from a graveyard.'),
  ];
  for (const entry of named) assert.equal(CARD_KINDS['sac-outlets'](entry), true, entry.name);
  for (const entry of notCosts) assert.equal(CARD_KINDS['sac-outlets'](entry), false, entry.name);
});
