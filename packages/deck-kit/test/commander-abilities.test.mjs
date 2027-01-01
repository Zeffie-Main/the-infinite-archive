import test from 'node:test';
import assert from 'node:assert/strict';
import { abilityConcepts, abilityMatchNames } from '../lib/commander-abilities.mjs';

let seq = 0;
function card(name, { type = 'Sorcery', text = '', ...extra } = {}) {
  seq += 1;
  return {
    oracle_id: `commander-abilities-test-${seq}`,
    name,
    type_line: type,
    oracle_text: text,
    colors: [],
    color_identity: [],
    legalities: { commander: 'legal' },
    layout: 'normal',
    faces: [],
    ...extra,
  };
}

function commander(name, text) {
  return card(name, { type: 'Legendary Creature — Human', text });
}

const COMMANDER_WORDINGS = [
  ['mill', 'Each opponent mills two cards.'],
  ['vehicles', 'Vehicles you control get +1/+1.'],
  ['equipment', 'Equipped creatures you control get +1/+1.'],
  ['goad', 'Whenever you goad a creature, draw a card.'],
  ['small artifact tokens', 'Whenever you sacrifice a Treasure, draw a card.'],
  ['legendary', 'Whenever you cast a legendary spell, draw a card.'],
];

test('#2110 each commander ability group matches its own wording', () => {
  for (const [group, text] of COMMANDER_WORDINGS) {
    assert.deepEqual(abilityConcepts([commander(`Worded ${group}`, text)]), [group], text);
  }
});

test('#2110 reminder text and opponents-only wording do not match an ability', () => {
  for (const [group, text] of COMMANDER_WORDINGS) {
    assert.deepEqual(abilityConcepts([commander(`Reminder ${group}`, `Flying.\n(${text})`)]), [], text);
  }
  assert.deepEqual(abilityConcepts([commander('Opponent Only', 'Whenever an opponent casts a spell, draw a card.')]), []);
  assert.deepEqual(abilityConcepts([commander('Opponent Landfall', 'Whenever an opponent plays a land, draw a card.')]), []);
});

test('#2110 one created legendary token clause or opponent sentence is cleaned before matching', () => {
  for (const text of [
    'When this card enters, create Boo, a legendary 1/1 red Hamster creature token with trample and haste.',
    'When this card enters, create Cragflame, a legendary colorless Equipment artifact token with equip {2}.',
    'When this card enters, create The Blackjack, a legendary 3/3 colorless Vehicle artifact token with flying and crew 2.',
  ]) assert.deepEqual(abilityConcepts([commander('Named Token Commander', text)]), [], text);

  assert.deepEqual(abilityConcepts([commander('Food For Legendaries', 'Whenever you cast a spell, create a Food token for each legendary creature you control.')]), ['small artifact tokens', 'legendary']);
  assert.deepEqual(abilityConcepts([commander('Legendary Copy', "Whenever you cast a spell, create a token that's a copy of target legendary creature.")]), ['legendary']);

  for (const text of [
    'Whenever an opponent casts a legendary spell, draw a card.',
    'When an opponent casts an Equipment spell, draw a card.',
    'Each opponent attacks with a Vehicle you control.',
    'Target opponent controls a legendary creature.',
  ]) assert.deepEqual(abilityConcepts([commander('Opponent Wording Commander', text)]), [], text);

  assert.deepEqual(abilityConcepts([commander('Opponent Mill Commander', 'Whenever an opponent mills one or more cards, draw a card.')]), ['mill']);
  assert.deepEqual(abilityConcepts([commander('Opponent Goad Commander', 'Each opponent attacks a creature you goaded this turn.')]), ['goad']);
});

test('#2110 cards that only destroy, exile, counter or steal Equipment or Vehicles are not support', () => {
  const cards = [
    card('Destroy Equipment', { text: 'Destroy target Equipment.' }),
    card('Exile Equipment', { text: 'Exile target Equipment.' }),
    card('Steal Equipment', { text: 'Gain control of target Equipment.' }),
    card('Destroy Vehicle', { text: 'Destroy target Vehicle.' }),
    card('Counter Vehicle', { text: 'Counter target Vehicle spell.' }),
    card('Steal Vehicle', { text: 'Gain control of target Vehicle.' }),
    card('Destroy Non-Equipment', { text: 'Destroy target non-Equipment creature.' }),
  ];
  assert.deepEqual([...abilityMatchNames(cards, 'equipment')], []);
  assert.deepEqual([...abilityMatchNames(cards, 'vehicles')], []);

  const support = [
    card('Equipment Card', { type: 'Artifact — Equipment', text: 'Equipped creature gets +1/+1.' }),
    card('Vehicle Card', { type: 'Artifact — Vehicle', text: 'Crew 1' }),
  ];
  assert.deepEqual([...abilityMatchNames(support, 'equipment')], ['equipment card']);
  assert.deepEqual([...abilityMatchNames(support, 'vehicles')], ['vehicle card']);
});

test('#2110 two abilities on one commander give both', () => {
  const both = commander('Mill Goad Commander', 'Each opponent mills two cards.\nWhenever you goad a creature, draw a card.');
  assert.deepEqual(abilityConcepts([both]), ['mill', 'goad']);
});
