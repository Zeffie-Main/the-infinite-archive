export function buildCommanderShortlist(options: {
  cards: unknown[];
  theme?: string | null;
  top?: number;
  [key: string]: unknown;
}): { commanders: { name: string; popularity_rank: number | null; evidence: number | null }[] };

export function suggestCommanders(options: {
  cards: unknown[];
  theme?: string | null;
  colors?: string | null;
  top?: number;
}): { name: string }[];
