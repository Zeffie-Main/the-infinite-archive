import { normalizeName } from './util.mjs';

// Popularity and reference-deck inclusion, kept in a leaf module so search,
// deck-builder and suggestions can share it without importing each other.
export function strengthParts(card, context) {
  const popularity = Number.isFinite(card.edhrec_rank) && card.edhrec_rank > 0 ? 1 / (1 + card.edhrec_rank / 10000) : null;
  const name = normalizeName(card.name);
  const inclusion = context.refCount
    ? (context.inclusion.get(name) ?? 0) / context.refCount
    : (context.generalInclusion?.get(name) ?? null);
  // Without own real decks, popularity alone put the same special-deck cards into many decks (#2158).
  const strength = !context.refCount && popularity != null && inclusion != null
    ? popularity / 3 + (2 * inclusion) / 3
    : ((popularity ?? 0) + (inclusion ?? 0)) / 2;
  return { popularity, inclusion, strength };
}
