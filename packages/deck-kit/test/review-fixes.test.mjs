import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLE_PATTERNS, roleCondition } from '../lib/analysis.mjs';
import { parseCollectionText } from '../lib/pool.mjs';

// Guards the v0.1 review findings: missed bracket-relevant wording and truncated quantities.
test('extra-turn and mass land denial patterns catch common wordings', () => {
  const t = (oracle_text) => ({ oracle_text });
  assert.ok(ROLE_PATTERNS.extraTurns(t('Target player takes two extra turns after this one.')));
  assert.ok(ROLE_PATTERNS.extraTurns(t('Take an extra turn after this one.')));
  assert.ok(ROLE_PATTERNS.massLandDenial(t('Destroy all artifacts, creatures, and lands. They can\'t be regenerated.')));
  assert.ok(ROLE_PATTERNS.massLandDenial(t('Destroy all lands.')));
  assert.ok(!ROLE_PATTERNS.massLandDenial(t('Destroy all nonland permanents.')));
});

test('a fractional CSV quantity is rejected, not truncated', () => {
  assert.throws(() => parseCollectionText('Name,Quantity\nSol Ring,1.5\n'), /invalid quantity/);
});

test('role seeds distinguish broad effects from narrow and conditional effects', () => {
  const t = (oracle_text) => ({ oracle_text });
  assert.equal(ROLE_PATTERNS.wipes(t('Destroy all nonland creatures.\nAwaken 4—{5}{W}{W}{W}')), true, 'Planar Outburst');
  assert.equal(ROLE_PATTERNS.wipes(t('Choose one —\n• Take Down deals 4 damage to target creature with flying.\n• Take Down deals 1 damage to each creature with flying.')), false, 'Take Down');
  assert.equal(ROLE_PATTERNS.removal(t('Vigilance\nLandfall — Whenever a land you control enters, exile target permanent card with mana value 3 or less from your graveyard.\nWhen this creature dies, put each permanent card exiled with it onto the battlefield under the control of that card\'s owner.')), false, 'Trove Warden');
  assert.equal(ROLE_PATTERNS.removal(t('Deathtouch (Any amount of damage this deals to a creature is enough to destroy it.)\nWhen this creature enters, destroy target artifact, enchantment, or land.')), true, 'Acidic Slime');
  assert.equal(ROLE_PATTERNS.draw(t('Target creature gets +2/+2 until end of turn.\nCoven — Then if you control three or more creatures with different powers, draw a card.')), false, 'Might of the Old Ways');
  assert.equal(ROLE_PATTERNS.draw(t('Look at the top three cards of your library. Put one into your hand and the rest on the bottom of your library.')), false);
  assert.equal(ROLE_PATTERNS.wipes(t('Destroy all creatures and planeswalkers.')), true);
  for (const text of ['Destroy all creatures your opponents control.', "Destroy all creatures you don't control.",
    'Destroy all creatures controlled by target player.', 'Destroy all creatures target player controls.']) {
    assert.equal(ROLE_PATTERNS.wipes(t(text)), true, text);
    assert.equal(roleCondition(t(text), 'wipes'), null, text);
  }
  assert.equal(ROLE_PATTERNS.wipes(t('Destroy all creatures you control.')), false);
  assert.equal(ROLE_PATTERNS.wipes(t('Destroy all creatures except for Dragons.')), false);
  assert.equal(ROLE_PATTERNS.wipes(t('If you control a commander, destroy all creatures.')), false);
  assert.equal(ROLE_PATTERNS.removal(t('Exile target creature card from a graveyard.')), false);
});

test('roleCondition says why a loosely matching card is not counted', () => {
  const t = (oracle_text, type_line = 'Sorcery') => ({ oracle_text, type_line });
  const takeDown = t('Choose one —\n• Take Down deals 4 damage to target creature with flying.\n• Take Down deals 1 damage to each creature with flying.');
  assert.equal(roleCondition(takeDown, 'wipes'), 'narrow');
  assert.equal(roleCondition(t('Destroy all creatures except for Dragons.'), 'wipes'), 'narrow');
  assert.equal(roleCondition(t('Destroy all creatures with power 2 or less.'), 'wipes'), 'narrow');
  assert.equal(roleCondition(t('Cosmotronic Wave deals 1 damage to each creature your opponents control.'), 'wipes'), 'narrow');
  assert.equal(roleCondition(t('If you control a commander, destroy all creatures.'), 'wipes'), 'conditional');
  assert.equal(roleCondition(t('Target creature gets +2/+2 until end of turn.\nCoven — Then if you control three or more creatures with different powers, draw a card.'), 'draw'), 'conditional', 'Might of the Old Ways');
  assert.equal(roleCondition(t('Choose one —\n• Counter target noncreature spell.\n• Draw two cards, then discard two cards.'), 'draw'), 'conditional', 'modal draw');
  assert.equal(roleCondition(t('Return target nonland permanent to its owner\'s hand. If this spell was kicked, draw a card.'), 'draw'), 'conditional');
  assert.equal(roleCondition(t('Whenever it attacks, you may remove three counters. If you do, you draw three cards.', 'Creature'), 'draw'), null, 'cost clause still counts');
  assert.equal(roleCondition(t('Draw two cards.'), 'draw'), null);
  assert.equal(roleCondition(t('Destroy all creatures.'), 'wipes'), null);
  assert.equal(roleCondition(t('Gain 2 life.'), 'draw'), null);
  assert.equal(roleCondition(t('Exile target permanent card from your graveyard.'), 'removal'), null);
});
