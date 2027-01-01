import { type DeckEntry, type DeckEntryCatalogFactsResponse } from "@mtg-tool/shared";
import { type DeckEntryFacts } from "./deck-facts.js";

type DeckFactKey = "manaValue" | "type" | "colors" | "rarity" | "set" | "manaCost";
export type DeckOrganizationKey = "name" | Exclude<DeckFactKey, "manaCost">;
export type DeckFact = DeckEntryCatalogFactsResponse["facts"][number][DeckFactKey];
export type DeckGroupMode = "none" | Exclude<DeckOrganizationKey, "name"> | "role";
export type DeckGroup = {
  label: string;
  rank: number;
  value: string | number | null;
  entries: DeckEntry[];
};

const colorWheel = ["W", "U", "B", "R", "G"] as const;
const roleGroups = {
  wipe: { label: "Board wipes", rank: 0 },
  counter: { label: "Counterspells", rank: 1 },
  removal: { label: "Removal", rank: 2 },
  ramp: { label: "Ramp", rank: 3 },
  tutor: { label: "Tutors", rank: 4 },
  draw: { label: "Card draw", rank: 5 },
  protection: { label: "Protection", rank: 6 },
  recursion: { label: "Recursion", rank: 7 },
  "graveyard-hate": { label: "Graveyard hate", rank: 8 },
} satisfies Record<NonNullable<DeckEntryFacts["role"]>, { label: string; rank: number }>;
const deckColorGroupNames: Record<string, string> = { W: "White", U: "Blue", B: "Black", R: "Red", G: "Green" };
// WotC's listed allied-then-enemy pair order; longer identities follow the
// same color-wheel rotation, with fewer colors before more colors.
const multicolorWheel = [
  "WU",
  "UB",
  "BR",
  "RG",
  "GW",
  "WB",
  "UR",
  "BG",
  "RW",
  "GU",
  "WUB",
  "UBR",
  "BRG",
  "RGW",
  "GWU",
  "WBR",
  "URG",
  "BGW",
  "RWU",
  "GUB",
  "WUBR",
  "UBRG",
  "BRGW",
  "RGWU",
  "GWUB",
  "WUBRG",
];

function knownTypeLine(facts: DeckEntryFacts | undefined): string | null {
  return facts?.type.state === "known" && typeof facts.type.value === "string" ? facts.type.value : null;
}

function landBucket(facts: DeckEntryFacts | undefined): "Nonbasic Lands" | "Basic Lands" | null {
  const typeLine = knownTypeLine(facts);
  if (!typeLine || !/\bLand\b/i.test(typeLine)) return null;
  return /\bBasic\s+Land\b/i.test(typeLine) ? "Basic Lands" : "Nonbasic Lands";
}

function topLevelType(facts: DeckEntryFacts | undefined): string {
  const typeLine = knownTypeLine(facts);
  if (!typeLine) return "Unknown";
  for (const type of ["Creature", "Planeswalker", "Instant", "Sorcery", "Artifact", "Enchantment", "Battle", "Kindred"])
    if (new RegExp(`\\b${type}\\b`, "i").test(typeLine)) return type;
  return "Other";
}

function identityColors(facts: DeckEntryFacts | undefined): string | null {
  const colorFact = facts?.colors;
  if (colorFact?.state !== "known" || !Array.isArray(colorFact.value)) return null;
  const knownColors = colorFact.value;
  return colorWheel.filter((color) => knownColors.includes(color)).join("");
}

function multicolorRank(facts: DeckEntryFacts | undefined): number {
  const colors = identityColors(facts);
  if (!colors || colors.length < 2) return -1;
  const index = multicolorWheel.findIndex(
    (pair) => pair.length === colors.length && [...pair].every((color) => colors.includes(color)),
  );
  return index < 0 ? multicolorWheel.length : index;
}

export function deckGroupFor(
  entry: DeckEntry,
  mode: DeckGroupMode,
  facts: DeckEntryFacts | undefined,
): Omit<DeckGroup, "entries"> {
  if (mode === "none" || entry.board === "commander") return { label: "", rank: 0, value: null };
  const land = landBucket(facts);
  if (land) return { label: land, rank: land === "Nonbasic Lands" ? 900 : 901, value: null };
  if (mode === "role") {
    const type = deckGroupFor(entry, "type", facts);
    if (type.label === "Unknown") return { label: "Card details unavailable", rank: 100 + type.rank, value: null };
    if (facts?.role) return { ...roleGroups[facts.role], value: facts.role };
    return { ...type, rank: 100 + type.rank };
  }
  if (mode === "type") {
    const label = topLevelType(facts);
    const rank = [
      "Creature",
      "Planeswalker",
      "Instant",
      "Sorcery",
      "Artifact",
      "Enchantment",
      "Battle",
      "Kindred",
      "Other",
      "Unknown",
    ].indexOf(label);
    return { label, rank, value: label };
  }
  if (mode === "colors") {
    const colors = identityColors(facts);
    if (colors === null) return { label: "Unknown", rank: 800, value: null };
    if (colors.length === 0) return { label: "Colorless", rank: 6, value: "" };
    if (colors.length > 1) return { label: "Multicolor", rank: 5, value: colors };
    return {
      label: deckColorGroupNames[colors] ?? "Unknown",
      rank: colorWheel.indexOf(colors as (typeof colorWheel)[number]),
      value: colors,
    };
  }
  const value = deckFactValue(facts?.[mode]);
  // Group labels read as words: rarity names start capital, set codes stay capitals.
  let label = value === null ? "Unknown" : String(value);
  if (value !== null && mode === "rarity") label = label.charAt(0).toUpperCase() + label.slice(1);
  if (value !== null && mode === "set") label = label.toUpperCase();
  return { label, rank: value === null ? 800 : 0, value };
}

export function compareDeckGroups(
  left: DeckGroup,
  right: DeckGroup,
  mode: DeckGroupMode,
  direction: "asc" | "desc",
): number {
  if (left.rank !== right.rank) return left.rank - right.rank;
  if (mode === "manaValue" || mode === "rarity" || mode === "set")
    return (
      compareDeckFact(left.value, right.value, direction) ||
      left.label.localeCompare(right.label, "en-US", { sensitivity: "base" })
    );
  return left.label.localeCompare(right.label, "en-US", { sensitivity: "base" });
}

function deckFactValue(fact: DeckFact | undefined): string | number | null {
  if (!fact || fact.state === "unknown") return null;
  return Array.isArray(fact.value) ? (fact.value.length ? fact.value.join(", ") : "Colorless") : fact.value;
}

export function deckFactLabel(fact: DeckFact | undefined): string {
  const value = deckFactValue(fact);
  return value === null ? "Unknown" : String(value);
}

function compareDeckFact(
  left: string | number | null,
  right: string | number | null,
  direction: "asc" | "desc",
): number {
  if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
  const result =
    typeof left === "number" && typeof right === "number"
      ? left - right
      : String(left).localeCompare(String(right), "en-US", { sensitivity: "base", numeric: true });
  return result * (direction === "asc" ? 1 : -1);
}

/** Sort by colors/type shares Group by's ranks, so a sort inside a group matches the
 * group's own order (#1336). Colorless leads a color sort; unknown facts sort last. */
function deckSortRank(
  entry: DeckEntry,
  sort: "type" | "colors",
  facts: DeckEntryFacts | undefined,
): { rank: number; tie: number } | null {
  const group = deckGroupFor(entry, sort, facts);
  if (group.label === "Unknown") return null;
  if (sort === "type") return { rank: group.rank, tie: 0 };
  // Lands keep the land bucket rank; Colorless moves from the group's last slot to
  // first, and multicolour breaks its shared rank by the colour wheel.
  if (group.rank >= 900) return { rank: group.rank, tie: 0 };
  return { rank: group.rank === 6 ? -1 : group.rank, tie: group.rank === 5 ? multicolorRank(facts) : 0 };
}

/** One Sort by comparator for the deck list and canvas: every group keeps its Group by
 * order, Sort by orders the cards inside each group, ties go by name, and direction
 * reverses the ordering (never the name tiebreak or an unknown card's last place). */
export function compareDeckEntries(
  left: DeckEntry,
  right: DeckEntry,
  sort: DeckOrganizationKey,
  direction: "asc" | "desc",
  factsByEntry: ReadonlyMap<string, DeckEntryFacts>,
): number {
  let primary = 0;
  if (sort === "type" || sort === "colors") {
    const leftRank = deckSortRank(left, sort, factsByEntry.get(left.entryId));
    const rightRank = deckSortRank(right, sort, factsByEntry.get(right.entryId));
    if (leftRank === null || rightRank === null) primary = leftRank === rightRank ? 0 : leftRank === null ? 1 : -1;
    else {
      const difference = leftRank.rank - rightRank.rank || leftRank.tie - rightRank.tie;
      primary = direction === "asc" ? difference : -difference;
    }
  } else {
    const value = (entry: DeckEntry) =>
      sort === "name" ? entry.name : deckFactValue(factsByEntry.get(entry.entryId)?.[sort]);
    primary = compareDeckFact(value(left), value(right), direction);
  }
  return (
    primary ||
    left.name.localeCompare(right.name, "en-US", { sensitivity: "base" }) ||
    left.entryId.localeCompare(right.entryId)
  );
}
