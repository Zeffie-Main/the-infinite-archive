import type { ResolvedDeck } from './deck.mjs';

export function jointHandProbability(
  groups: { count: number; tags: string[] }[],
  options?: { draws?: number; requirements?: Record<string, { min?: number; max?: number }> },
): number;

export function drawConsistency(deck: ResolvedDeck, properties?: unknown): {
  assumptions: string[];
  keepableOpener: number;
  threeLandsByTurnThree: number;
  rampByTurnThree?: number;
  twoRampByTurnThree?: number;
  commanderOnCurve?: number;
  averageLandsInOpener: number;
} | null;
