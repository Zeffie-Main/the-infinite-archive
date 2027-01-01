// Local declarations for the plain ESM modules consumed by the API adapter.
declare namespace DeckKitManaRuntime {
  interface Card {
    name: string;
    oracle_id?: string | null;
    layout?: string | null;
    color_identity?: string[] | null;
    produced_mana?: string[] | null;
    cmc?: number | null;
    type_line?: string | null;
    oracle_text?: string | null;
    mana_cost?: string | null;
    faces?: { mana_cost?: string | null; type_line?: string | null; oracle_text?: string | null }[];
  }

  type Pips = Record<import("@mtg-tool/shared").DeckKitManaColor, number>;
  type SourceLedger = (
    entries: { card: Card; quantity: number }[],
    options: {
      identity: string[];
      commanders: Card[];
      pipsOf: (card: Card) => Pips | null;
    },
  ) => Pick<import("@mtg-tool/shared").DeckKitManaLedger, "colors" | "by_cast_turn" | "target" | "model">;
}

declare module "*/deck-kit/lib/mana-sources.mjs" {
  export const manaSourceLedger: DeckKitManaRuntime.SourceLedger;
  export function manaClassification(
    entries: { card: DeckKitManaRuntime.Card; quantity: number }[],
    options?: { commanders?: DeckKitManaRuntime.Card[] },
  ): { conditionalSources: string[]; unclassifiedSources: string[]; unclassifiedDemand: string[] };
  export function manaColors(card: DeckKitManaRuntime.Card): {
    colors: Set<string>;
    restricted: Set<string>;
    conditional: boolean;
    colorless: boolean;
    reviewed: boolean;
  };
}

declare module "*/deck-kit/lib/util.mjs" {
  export function isBasicLand(card: DeckKitManaRuntime.Card): boolean;
  export function isLand(card: DeckKitManaRuntime.Card): boolean;
  export function isSpellLand(card: DeckKitManaRuntime.Card): boolean;
}

declare module "*/deck-kit/lib/mana-pips-sources.mjs" {
  export function manaPipsAndSources(
    entries: { card: DeckKitManaRuntime.Card; quantity: number }[],
    options?: {
      unknown?: { name: string; quantity: number }[];
      identity?: string[] | null;
      players?: number | null;
    },
  ): {
    pips: DeckKitManaRuntime.Pips;
    hybridPips: { colors: string; count: number }[];
    phyrexianPips: DeckKitManaRuntime.Pips;
    sources: DeckKitManaRuntime.Pips | null;
    lands: { untapped: number; tapped: number; conditional: number; unknown: number };
    notCounted: { count: number; names: string[] };
  };
}

declare module "*/deck-kit/lib/bracket-policy.mjs" {
  export function isPermanentFastMana(card: DeckKitManaRuntime.Card): boolean;
}

declare module "*/deck-kit/lib/social-policy.mjs" {
  export function loadReviewedSocialFlags(): unknown;
  export function socialExclusionConflicts(policy: unknown, names: string[]): string[];
  export function socialFlagReport(
    deck: unknown,
    options: { document: unknown },
  ): { rows: import("@mtg-tool/shared").DeckKitSocialFlagRow[] };
  export function socialPolicyEvidence(analysis: unknown): {
    massLandDenial: { count: number | null; known: boolean };
    chainedExtraTurns: { count: number | null; known: boolean };
    combos: { two_card: number | null; known: boolean };
    saltFlags: {
      stax: { count: number | null; known: boolean };
      freeInteraction: { count: number | null; known: boolean };
    };
  };
}
