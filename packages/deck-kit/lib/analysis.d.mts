// Type declarations for the kit modules the API imports (#607). Runtime stays plain ESM.
import type { ResolvedDeck } from './deck.mjs';
import type { FormatProfile } from './format-profile.mjs';
import type { Gap } from './gaps.mjs';
import type { SpellbookEvidence } from './combos.mjs';

export const ROLE_LABELS: Readonly<Partial<Record<string, string>>>;

export interface DeckKitCounts {
  commanders: string[];
  nonland: number;
  types: Record<string, number>;
  rarities: Record<string, number>;
}

export interface DeckKitPreconMetric {
  key: string;
  label: string;
  value: number | null;
  pass: boolean | null;
  status: string;
  note?: string;
}

export interface AnalyzedDeck {
  commanders: string[];
  colorIdentity: string[] | null;
  total: number;
  unknownCards: number;
  unknownNames: string[];
  lands: number;
  spellLands: number;
  nonlandAverageMv: number | null;
  manaLimit: number;
  nonlandMvCards: number;
  counts: DeckKitCounts;
  tapped: {
    always: number;
    conditional: number;
    fetch: number;
    probability: number | null;
  };
  precon: {
    status: string;
    failing: string[];
    unknown: string[];
    unreviewed: string[];
    metrics: DeckKitPreconMetric[];
  };
  gaps: Gap[];
  combos: { known: boolean };
}

export function analyzeDeck(
  deck: ResolvedDeck,
  options?: Partial<SpellbookEvidence> & { profile?: FormatProfile; speed?: boolean; cedhSignal?: CedhSignal | null; manaLimit?: number },
): AnalyzedDeck;

export interface CedhSignal {
  staples: string[];
  threshold: number;
  source: string;
  date: string;
}
