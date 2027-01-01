import { manaClassification, manaColors } from './mana-sources.mjs';
import { classifyLandEntry, landSupport } from './roles.mjs';
import { isLand, isSpellLand, WUBRG } from './util.mjs';

const COLORS = WUBRG.split('');
const zeroColors = () => Object.fromEntries(COLORS.map((color) => [color, 0]));
const hybridList = (hybrid) =>
  [...hybrid].sort(([left], [right]) => left.localeCompare(right)).map(([colors, count]) => ({ colors, count }));

// #1210: one block's worth of mana facts. Hybrid and Phyrexian symbols keep their
// own counts instead of being split into a guessed colour, and a source is only
// counted where the card's own mana facts classify it.
export function manaPipCounts(manaCost) {
  const pips = zeroColors();
  const phyrexianPips = zeroColors();
  const hybrid = new Map();
  for (const symbol of String(manaCost ?? '').match(/\{[^}]+\}/g) ?? []) {
    const body = symbol.slice(1, -1).toUpperCase();
    const colors = COLORS.filter((color) => body.includes(color));
    if (!colors.length) continue;
    if (colors.length > 1) {
      const key = colors.join('/');
      hybrid.set(key, (hybrid.get(key) ?? 0) + 1);
    } else if (body.includes('P')) phyrexianPips[colors[0]] += 1;
    else pips[colors[0]] += 1;
  }
  return { pips, hybridPips: hybridList(hybrid), phyrexianPips };
}

function aggregate(entries) {
  const byCard = new Map();
  for (const entry of entries) {
    const key = entry.card.oracle_id ?? entry.card.name;
    const existing = byCard.get(key);
    if (existing) existing.quantity += entry.quantity;
    else byCard.set(key, { card: entry.card, quantity: entry.quantity });
  }
  return [...byCard.values()];
}

const isManaRock = (card) => !isLand(card) && /\bArtifact\b/i.test(card.type_line ?? '');

export function manaPipsAndSources(entries, { unknown = [], identity = null, players = null } = {}) {
  const cards = aggregate(entries);
  const unknownCards = unknown.reduce((total, entry) => total + entry.quantity, 0);
  const support = landSupport(cards, { unknownCards, players });
  const unclassified = new Set(manaClassification(cards).unclassifiedSources);
  const pips = zeroColors();
  const phyrexianPips = zeroColors();
  const hybrid = new Map();
  const sources = identity == null ? null : zeroColors();
  const lands = { untapped: 0, tapped: 0, conditional: 0, unknown: 0 };
  // One card can miss more than one fact; count its copies once.
  const notCounted = new Map();
  const mark = (card, quantity) => {
    const key = card.oracle_id ?? card.name;
    const existing = notCounted.get(key);
    notCounted.set(key, { name: card.name, quantity: Math.max(existing?.quantity ?? 0, quantity) });
  };

  for (const { card, quantity } of cards) {
    const land = isLand(card);
    if (!land || isSpellLand(card)) {
      if (card.mana_cost == null) mark(card, quantity);
      const counted = manaPipCounts(card.mana_cost);
      for (const color of COLORS) {
        pips[color] += counted.pips[color] * quantity;
        phyrexianPips[color] += counted.phyrexianPips[color] * quantity;
      }
      for (const { colors, count } of counted.hybridPips) {
        hybrid.set(colors, (hybrid.get(colors) ?? 0) + count * quantity);
      }
    }
    if (land) {
      const info = classifyLandEntry(card, support);
      if (info.support === 'unknown') {
        lands.unknown += quantity;
        mark(card, quantity);
      }
      if (info.tapped === 'conditional') lands.conditional += quantity;
      else if (info.tapped === 'none') lands.untapped += quantity;
      else lands.tapped += quantity;
    }
    if ((land || isManaRock(card)) && sources) {
      const made = manaColors(card);
      const colors = [...made.colors].filter((color) => identity.includes(color));
      if (colors.length) for (const color of colors) sources[color] += quantity;
      else if (unclassified.has(card.name) || (made.conditional && !made.colors.size)) mark(card, quantity);
    }
  }

  for (const entry of unknown) mark(entry, entry.quantity);
  const missing = [...notCounted.values()];
  return {
    pips,
    hybridPips: hybridList(hybrid),
    phyrexianPips,
    sources,
    lands,
    notCounted: {
      count: missing.reduce((total, entry) => total + entry.quantity, 0),
      names: missing.map((entry) => entry.name).sort(),
    },
  };
}
