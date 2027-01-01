// Type declarations for the kit modules the API imports (#607). Runtime stays plain ESM.
import type { KitCard } from './data.mjs';

export type DeckSection = 'commander' | 'main' | 'sideboard' | 'maybeboard' | 'companion';

export interface ParsedDeckEntry {
  inputName: string;
  setCode: string | null;
  collectorNumber: string | null;
  finish: string | null;
  section: DeckSection;
  quantity: number;
  raw: string;
  fromFlag?: boolean;
}

export interface ParsedDeck {
  entries: ParsedDeckEntry[];
}

export interface ResolvedDeckEntry extends ParsedDeckEntry {
  card: KitCard;
}

export interface ResolvedDeck {
  commanders: ResolvedDeckEntry[];
  main: ResolvedDeckEntry[];
  excluded: ResolvedDeckEntry[];
  excludedUnknown: { name: string; quantity: number; section: string }[];
  unknown: { name: string; quantity: number }[];
  entries: ResolvedDeckEntry[];
}

export interface AmbiguousDeckCard {
  name: string;
  matches: string[];
}

export function parseDeckText(text: string, options?: { commanders?: string[] }): ParsedDeck;
export function resolveDeck(parsed: ParsedDeck, cards: KitCard[]): ResolvedDeck;
export function ambiguousDeckCards(parsed: ParsedDeck, cards: KitCard[]): AmbiguousDeckCard[];
