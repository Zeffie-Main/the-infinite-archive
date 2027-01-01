// Type declarations for the gap collector the API imports (#1113). Runtime stays plain ESM.

export type GapKind =
  | 'unknown-card'
  | 'unclassified-mana-source'
  | 'unclassified-mana-demand'
  | 'conditional-mana-source'
  | 'unknown-color-identity'
  | 'unchecked-bracket-rule'
  | 'unreviewed-precon-metric'
  | 'unknown-precon-metric';

export interface Gap {
  kind: GapKind;
  name: string;
  reason: string;
  source: string;
}

export function collectGaps(analysis: unknown): Gap[];
