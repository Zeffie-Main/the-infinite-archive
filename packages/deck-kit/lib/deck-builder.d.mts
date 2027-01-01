import type { CedhSignal } from './analysis.mjs';
import type { KitCard, OracleTagData } from './data.mjs';
import type { ResolvedDeck } from './deck.mjs';
import type { ForgeLists } from './forge-lists.mjs';
import type { CommanderCardsStore } from './commander-cards.mjs';
import type { KitRefs } from './refs.mjs';

export interface ResolvedBuildPool {
  matched: { card: KitCard; name: string; quantity: number; lots: [] }[];
  basics: ResolvedBuildPool['matched'];
  matchedQuantity: number;
  unmatched: [];
}

export function buildDecks(
  request: {
    intent: 'build' | 'fill';
    commanders: string[];
    pool: { kind: 'any' } | { kind: 'csv'; path: string } | { kind: 'csv-plus-buys'; path: string };
    budget?: { maxPerCard?: number; maxTotal?: number };
    complexity?: {
      minLands?: number;
      maxLands?: number;
      maxNonlandAverageMv?: number;
      onlyTypes?: string[];
      excludeTypes?: string[];
      rarities?: string[];
      typeCounts?: Partial<Record<string, { min?: number; max?: number }>>;
      roleCounts?: {
        ramp?: { min?: number; max?: number };
        draw?: { min?: number; max?: number };
        removal?: { min?: number; max?: number };
        wipes?: { min?: number; max?: number };
        tutors?: { max?: number };
      };
    };
    bracket?: number;
    variants?: number;
  },
  options: {
    cards: KitCard[];
    partialDeck?: ResolvedDeck;
    pool?: ResolvedBuildPool;
    strictOwnedPool?: boolean;
    tags?: OracleTagData | null;
    forgeLists?: ForgeLists | null;
    refs?: KitRefs | null;
    commanderCards?: CommanderCardsStore | null;
    review?: { cards: Record<string, string[]> } | null;
    cedhSignal?: CedhSignal | null;
  },
): {
  variants: {
    id: string;
    profile: string;
    status: 'complete' | 'provisional' | 'incomplete';
    deck: ResolvedDeck;
    open: { message: string }[];
    shortfalls: { code: string; message: string }[];
    warnings: {
      code: string;
      message: string;
      actual?: number;
      type?: string;
      role?: string;
      needed?: number;
      min?: number;
      max?: number;
    }[];
    bracket: { requested: number | null; status: string; reason: string | null };
    budget: {
      per_card: number | null;
      total: number | null;
      spend: {
        known: boolean;
        total: number | null;
        cards: {
          name: string;
          quantity: number;
          owned_copies: number;
          free_copies: number;
          paid_copies: number;
          unit_price: number | null;
          cost: number | null;
          state: string;
        }[];
      };
      exercised: boolean | null;
      reason: string;
      excluded_candidates: number;
    };
  }[];
};
