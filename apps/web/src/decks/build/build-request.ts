import type { DeckKitBuildRequest } from "@mtg-tool/shared";
import { useSyncExternalStore } from "react";

/** The kit writes "two-card-combos"; people read "two-card combos". */
export const noGoText = (noGo: string) => noGo.replace(/-(?!card)/g, " ");

type LimitWishes = Pick<
  DeckKitBuildRequest,
  | "minLands"
  | "maxLands"
  | "maxAverageManaValue"
  | "onlyTypes"
  | "leaveOutTypes"
  | "rarities"
  | "exclude"
  | "amounts"
  | "typeAmounts"
>;

const AMOUNT_LABELS = {
  ramp: "Ramp",
  draw: "Card draw",
  removal: "Removal",
  wipes: "Board wipes",
  tutors: "Tutors",
} as const;
const AMOUNT_ORDER = ["ramp", "draw", "removal", "wipes", "tutors"] as const;
const TYPE_AMOUNT_LABELS: Record<string, string> = {
  creatures: "Creatures",
  artifacts: "Artifacts",
  enchantments: "Enchantments",
  instants: "Instants",
  sorceries: "Sorceries",
  spells: "Instants and sorceries",
  planeswalkers: "Planeswalkers",
  counterspells: "Counterspells",
  "mana-rocks": "Mana rocks",
  "sac-outlets": "Sac outlets",
};
const SAME_PLURAL_TYPE =
  /(?:folk|kin|fish|sheep|samurai|eldrazi|dauthi|soltari|thalakos|aetherborn|vedalken|nephilim|viashino|kavu|kirin|slith|kor|myr)$/;
const pluralTypeForm = (type: string) => {
  if (SAME_PLURAL_TYPE.test(type)) return type;
  if (type === "mouse") return "mice";
  if (/[^aeiou]y$/.test(type)) return `${type.slice(0, -1)}ies`;
  if (/fe$/.test(type)) return `${type.slice(0, -2)}ves`;
  if (/f$/.test(type)) return `${type.slice(0, -1)}ves`;
  if (/(?:s|x|z|ch|sh)$/.test(type)) return `${type}es`;
  return `${type}s`;
};
const typeAmountLabel = (type: string) =>
  TYPE_AMOUNT_LABELS[type] ??
  pluralTypeForm(type)
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

function amountValue({ min, max }: { min?: number; max?: number }): string {
  if (min == null) return `at most ${max}`;
  if (max == null) return `at least ${min}`;
  return min === max ? String(min) : `${min} to ${max}`;
}

export function buildLimitFacts({
  minLands,
  maxLands,
  maxAverageManaValue,
  onlyTypes,
  leaveOutTypes,
  rarities,
  exclude,
  amounts,
  typeAmounts,
}: LimitWishes): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  if (minLands != null || maxLands != null) {
    let lands: string;
    if (minLands == null) lands = `at most ${maxLands}`;
    else if (maxLands == null) lands = `at least ${minLands}`;
    else lands = minLands === maxLands ? String(minLands) : `${minLands} to ${maxLands}`;
    rows.push({ label: "Lands", value: lands });
  }
  for (const job of AMOUNT_ORDER) {
    const amount = amounts.find((entry) => entry.job === job);
    if (!amount) continue;
    rows.push({ label: AMOUNT_LABELS[job], value: amountValue(amount) });
  }
  for (const amount of typeAmounts ?? []) {
    rows.push({ label: typeAmountLabel(amount.type), value: amountValue(amount) });
  }
  if (maxAverageManaValue != null) rows.push({ label: "Average mana value", value: `up to ${maxAverageManaValue}` });
  const plural = (type: LimitWishes["onlyTypes"][number]) =>
    type === "sorcery" ? "sorceries" : type === "kindred" ? "kindred cards" : `${type}s`;
  if (onlyTypes.length) rows.push({ label: "Only", value: onlyTypes.map(plural).join(", ") });
  const excluded = [...leaveOutTypes.map(plural), ...exclude];
  if (excluded.length) rows.push({ label: "Leave out", value: excluded.join(", ") });
  if (rarities.length) rows.push({ label: "Rarity", value: rarities.join(", ") });
  return rows;
}

let pending: { deckId: string; request: DeckKitBuildRequest } | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

/** One in-memory hand-over from chat to Build mode; a newer request replaces the last. */
export function requestDeckBuild(deckId: string, request: DeckKitBuildRequest): void {
  pending = { deckId, request };
  notify();
}

export function clearPendingDeckBuild(deckId: string): void {
  if (pending?.deckId !== deckId) return;
  pending = null;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = (deckId: string) => (pending?.deckId === deckId ? pending.request : null);

export function usePendingDeckBuild(deckId: string): DeckKitBuildRequest | null {
  return useSyncExternalStore(
    subscribe,
    () => snapshot(deckId),
    () => snapshot(deckId),
  );
}
