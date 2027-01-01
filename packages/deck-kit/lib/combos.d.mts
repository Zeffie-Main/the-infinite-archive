import type { ResolvedDeck } from './deck.mjs';

interface SpellbookCombo {
  cards: string[];
  count: number;
  id?: string | null;
  bracketTag?: string | null;
}

export interface SpellbookEvidence {
  combos: { identity: string; included: SpellbookCombo[]; almostIncluded: SpellbookCombo[] } | null;
  spellbook: {
    tag: string;
    bracket: number | null;
    fetched_at: string | null;
    combos: { cards: string[]; relevant: boolean }[];
    cards?: { checked?: string[]; massLandDenial: string[]; extraTurn: string[] };
  } | null;
}

export function loadCachedDeckSpellbook(deck: ResolvedDeck, dataDir: string, now?: number): Promise<SpellbookEvidence>;
export function spellbookCacheIdentity(dataDir: string): Promise<string>;
export function spellbookDeckHash(deck: ResolvedDeck): string;
export function refreshDeckSpellbook(
  deck: ResolvedDeck,
  options?: { dataDir?: string; timeoutMs?: number; now?: number; attempts?: number },
): Promise<void>;
