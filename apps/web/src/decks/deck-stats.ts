import type { DeckEntry, DeckEntryCatalogFactsResponse } from "@mtg-tool/shared";

type EntryFacts = DeckEntryCatalogFactsResponse["facts"][number];

export const deckStatColors = ["W", "U", "B", "R", "G"] as const;
export const deckStatTypes = [
  "Creature",
  "Planeswalker",
  "Battle",
  "Instant",
  "Sorcery",
  "Artifact",
  "Enchantment",
  "Land",
] as const;
export const curveCap = 7;

export type DeckStats = {
  total: number;
  /** Cards whose type or mana value is not in the catalog facts; never guessed into a bucket. */
  unknown: number;
  /** Cards with a known nonland front face, by card mana value; the last bucket is `curveCap` and up. */
  curve: number[];
  /** Mean card mana value of cards with a known nonland front face, or null when none are known. */
  averageManaValue: number | null;
  /** Cards per color; multicolor cards count once per color. */
  colors: Record<(typeof deckStatColors)[number] | "C", number>;
  /** One primary type per card, Land first, so a card with a land face counts as a Land. */
  types: Record<(typeof deckStatTypes)[number], number>;
};

// Land before Creature so Dryad Arbor counts as a land; one primary type per card.
const typePriority = [
  "Land",
  "Creature",
  "Planeswalker",
  "Battle",
  "Instant",
  "Sorcery",
  "Artifact",
  "Enchantment",
] as const;

type PrimaryType = (typeof typePriority)[number];

function primaryType(typeLine: string | undefined): PrimaryType | undefined {
  if (!typeLine) return undefined;
  return typePriority.find((candidate) => typeLine.includes(candidate));
}

// Faces are joined with " // "; the front face decides the curve, never the back face.
function frontFaceTypeLine(typeLine: string | undefined): string | undefined {
  const [front] = typeLine?.split(" // ") ?? [];
  return front?.trim() || undefined;
}

export function isDeckStatsEntry(entry: DeckEntry): boolean {
  return entry.board === "commander" || entry.board === "mainboard";
}

type StatColor = (typeof deckStatColors)[number] | "C";
export type StatFocus =
  | { kind: "curve"; value: number }
  | { kind: "color"; value: StatColor }
  | { kind: "type"; value: (typeof deckStatTypes)[number] };

/** The one place that reads a card's facts into the buckets the charts count, so a bar and its focus never differ. */
function statBuckets(fact: EntryFacts | undefined) {
  const typeLine = fact?.type.state === "known" && typeof fact.type.value === "string" ? fact.type.value : undefined;
  const type = primaryType(typeLine);
  if (!fact || !type) return undefined;
  const colors = fact.colors.state === "known" && Array.isArray(fact.colors.value) ? fact.colors.value : undefined;
  const frontType = primaryType(frontFaceTypeLine(typeLine));
  const manaValue =
    fact.manaValue.state === "known" && typeof fact.manaValue.value === "number" ? fact.manaValue.value : undefined;
  // Curve: a land front face is off the curve; any other front face needs a type and a mana value to be counted.
  const onCurve = frontType !== "Land";
  const bucket =
    onCurve && frontType && manaValue !== undefined ? Math.min(Math.floor(manaValue), curveCap) : undefined;
  return { type, colors, onCurve, bucket, manaValue };
}

/** Whether a Build-mode chart focus counts this entry: exactly the cards that bar counts, never unknown facts. */
export function deckEntryMatchesStatFocus(entry: DeckEntry, fact: EntryFacts | undefined, focus: StatFocus): boolean {
  if (!isDeckStatsEntry(entry)) return false;
  const buckets = statBuckets(fact);
  if (!buckets) return false;
  if (focus.kind === "type") return buckets.type === focus.value;
  if (focus.kind === "curve") return buckets.bucket === focus.value;
  if (!buckets.colors) return false;
  return focus.value === "C" ? buckets.colors.length === 0 : buckets.colors.includes(focus.value);
}

export function statFocusCount(stats: DeckStats, focus: StatFocus): number {
  return focus.kind === "curve"
    ? (stats.curve[focus.value] ?? 0)
    : focus.kind === "color"
      ? stats.colors[focus.value]
      : stats.types[focus.value];
}

/**
 * Mana values are the catalog's card-level values: transform, adventure and modal
 * double-faced cards use the front face's value, and split/fuse cards use the official
 * combined value (Fire // Ice is 4). Type counts use the whole joined type line with Land
 * first; the curve and average skip only a land front face, so a spell//land counts as a
 * Land and also sits on the curve at its spell value (Bala Ged Recovery, 3).
 */
export function computeDeckStats(entries: readonly DeckEntry[], facts: ReadonlyMap<string, EntryFacts>): DeckStats {
  const stats: DeckStats = {
    total: 0,
    unknown: 0,
    curve: Array.from({ length: curveCap + 1 }, () => 0),
    averageManaValue: null,
    colors: { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 },
    types: Object.fromEntries(deckStatTypes.map((type) => [type, 0])) as DeckStats["types"],
  };
  let manaValueTotal = 0;
  let manaValueCards = 0;
  for (const entry of entries) {
    if (!isDeckStatsEntry(entry)) continue;
    stats.total += entry.quantity;
    const buckets = statBuckets(facts.get(entry.entryId));
    if (!buckets) {
      stats.unknown += entry.quantity;
      continue;
    }
    stats.types[buckets.type] += entry.quantity;
    if (buckets.colors) {
      if (buckets.colors.length === 0) stats.colors.C += entry.quantity;
      for (const color of buckets.colors) stats.colors[color] += entry.quantity;
    }
    if (!buckets.onCurve) continue;
    if (buckets.bucket === undefined || buckets.manaValue === undefined) {
      stats.unknown += entry.quantity;
      continue;
    }
    stats.curve[buckets.bucket] = (stats.curve[buckets.bucket] ?? 0) + entry.quantity;
    manaValueTotal += buckets.manaValue * entry.quantity;
    manaValueCards += entry.quantity;
  }
  if (manaValueCards > 0) stats.averageManaValue = Math.round((manaValueTotal / manaValueCards) * 100) / 100;
  return stats;
}
