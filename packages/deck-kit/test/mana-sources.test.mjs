import test from 'node:test';
import assert from 'node:assert/strict';
import { dependableColors } from '../lib/mana-sources.mjs';

const land = (name, oracle_text) => ({ name, oracle_id: name, type_line: 'Land', oracle_text });
const sorted = (value) => [...value].sort();

// #1907: one row per dependable-colour rule, using Oracle text copied from data/cards.json.
const ROWS = [
  ['Branch of Vitu-Ghazi: triggered add', "Branch of Vitu-Ghazi", "{T}: Add {C}.\nDisguise {3} (You may cast this card face down for {3} as a 2/2 creature with ward {2}. Turn it face up any time for its disguise cost.)\nWhen this land is turned face up, add two mana of any one color. Until end of turn, you don't lose this mana as steps and phases end.", []],
  ["Mirrodin's Core: remove a counter", "Mirrodin's Core", "{T}: Add {C}.\n{T}: Put a charge counter on this land.\n{T}, Remove a charge counter from this land: Add one mana of any color.", []],
  ['Rainbow Vale: hands itself over', 'Rainbow Vale', "{T}: Add one mana of any color. An opponent gains control of this land at the beginning of the next end step.", []],
  ['Tarnished Citadel: add line deals 3 damage', 'Tarnished Citadel', "{T}: Add {C}.\n{T}: Add one mana of any color. This land deals 3 damage to you.", []],
  ['City of Brass: 1 damage trigger is fine', 'City of Brass', "Whenever this land becomes tapped, it deals 1 damage to you.\n{T}: Add one mana of any color.", ['B', 'G', 'R', 'U', 'W']],
  ['Battlefield Forge: add line deals 1 damage', 'Battlefield Forge', "{T}: Add {C}.\n{T}: Add {R} or {W}. This land deals 1 damage to you.", ['R', 'W']],
  ['Fiery Islet: pay 1 life is fine', 'Fiery Islet', "{T}, Pay 1 life: Add {U} or {R}.\n{1}, {T}, Sacrifice this land: Draw a card.", ['R', 'U']],
  ['Lotus Vale: sacrifice two untapped lands to enter', 'Lotus Vale', "If this land would enter, sacrifice two untapped lands instead. If you do, put this land onto the battlefield. If you don't, put it into its owner's graveyard.\n{T}: Add three mana of any one color.", []],
  ['Lotus Field: sacrifice two lands when it enters', 'Lotus Field', "Hexproof\nThis land enters tapped.\nWhen this land enters, sacrifice two lands.\n{T}: Add three mana of any one color.", []],
  ['Kjeldoran Outpost: sacrifice a Plains to enter', 'Kjeldoran Outpost', "If this land would enter, sacrifice a Plains instead. If you do, put this land onto the battlefield. If you don't, put it into its owner's graveyard.\n{T}: Add {W}.\n{1}{W}, {T}: Create a 1/1 white Soldier creature token.", []],
  ["Treva's Ruins: return a land to hand keeps colours", "Treva's Ruins", "When this land enters, sacrifice it unless you return a non-Lair land you control to its owner's hand.\n{T}: Add {G}, {W}, or {U}.", ['G', 'U', 'W']],
  ["Rith's Grove: return a land to hand keeps colours", "Rith's Grove", "When this land enters, sacrifice it unless you return a non-Lair land you control to its owner's hand.\n{T}: Add {R}, {G}, or {W}.", ['G', 'R', 'W']],
  ["Dromar's Cavern: return a land to hand keeps colours", "Dromar's Cavern", "When this land enters, sacrifice it unless you return a non-Lair land you control to its owner's hand.\n{T}: Add {W}, {U}, or {B}.", ['B', 'U', 'W']],
  ['Simic Growth Chamber: bounce trigger keeps colours', 'Simic Growth Chamber', "This land enters tapped.\nWhen this land enters, return a land you control to its owner's hand.\n{T}: Add {G}{U}.", ['G', 'U']],
  ['Command Tower: any-colour line', 'Command Tower', "{T}: Add one mana of any color in your commander's color identity.", ['B', 'G', 'R', 'U', 'W']],
  ['Savannah: plain dual line', 'Savannah', "({T}: Add {G} or {W}.)", ['G', 'W']],
  ['Evolving Wilds: none by itself', 'Evolving Wilds', "{T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.", []],
  ['Shire Terrace: sacrifice cost and paid fetch only', 'Shire Terrace', "{T}: Add {C}.\n{1}, {T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.", []],
  ['Skirge Familiar: discard cost', 'Skirge Familiar', "Flying\nDiscard a card: Add {B}.", []],
  ['Sunken Palace: exile cost', 'Sunken Palace', "This land enters tapped.\n{T}: Add {U}.\n{1}{U}, {T}, Exile seven cards from your graveyard: Add {U}. When you spend this mana to cast a spell or activate an ability, copy that spell or ability. You may choose new targets for the copy. (Mana abilities can't be copied.)", ['U']],
  ['Paliano, the High City: draft choice', 'Paliano, the High City', "Reveal this card as you draft it. The player to your right chooses a color, you choose another color, then the player to your left chooses a third color.\n{T}: Add one mana of any color chosen as you drafted cards named Paliano, the High City.", []],
  ["Survivors' Encampment: tap another permanent", "Survivors' Encampment", "{T}: Add {C}.\n{T}, Tap an untapped creature you control: Add one mana of any color.", []],
  ['Mogg Hollows: self-tap drawback', 'Mogg Hollows', "{T}: Add {C}.\n{T}: Add {R} or {G}. This land doesn't untap during your next untap step.", []],
  ['Hickory Woodlot: depletion counters', 'Hickory Woodlot', "This land enters tapped with two depletion counters on it.\n{T}, Remove a depletion counter from this land: Add {G}{G}. If there are no depletion counters on this land, sacrifice it.", []],
  ['Lazotep Quarry: sacrifice cost', 'Lazotep Quarry', "{T}: Add {C}.\n{T}, Sacrifice a creature: Add one mana of any color.\n{X}{2}, {T}, Sacrifice a Desert: Exile target creature card with mana value X from your graveyard. Create a token that's a copy of it, except it's a 4/4 black Zombie. Activate only as a sorcery.", []],
];

test('#1907 dependableColors counts only plain tap colours that repeat', () => {
  for (const [label, name, oracleText, expected] of ROWS) {
    assert.deepEqual(sorted(dependableColors(land(name, oracleText))), expected, label);
  }
});
