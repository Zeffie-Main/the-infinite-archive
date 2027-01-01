// Review of the committed baseline definitions (#1146). Deck card reviews live in reviewed-roles.json.
export const reviewedPreconMetrics = {
  reviewer: 'Main-reviewed #1146',
  date: '2026-12-10',
  source: 'docs/ANALYZE_CONTRACT.md §4.1 Floors, §4.4 Role review gate and Research findings, plus lib/reviewed-roles.json conventions',
  corpus: 'source: MTGJSON 5.3.0+20261105, 88 Commander precons from 2023 on, medians',
  metrics: {
    ramp: {
      target: '≥ 10 (9 with average MV under 3)',
      definition: 'Count copies with the reviewed ramp role: extra mana, extra lands onto the battlefield, Treasure, or general spell discounts. Own-spell and activated-ability discounts do not count.',
    },
    draw: {
      target: '≥ 11',
      definition: 'Count copies with the reviewed draw role: effects that put extra cards into your hand, including selection into hand, investigate and token abilities that draw cards. Looting, connive, rummaging and impulse draw do not count.',
    },
    removal: {
      target: '≥ 6',
      definition: 'Count copies with the reviewed removal role: targeted interaction that removes an opposing permanent, and counterspells. Untargeted edicts do not count.',
    },
    wipes: {
      target: '≥ 2',
      definition: 'Count copies with the reviewed wipes role: mass removal of creatures or other nonland permanents, including conditional sweepers. Graveyard exile does not count.',
    },
  },
};
