export interface ForgeLists {
  source?: string;
  forge_build: string;
  game_changers: string[];
  mass_land_denial: string[];
  extra_turns: string[];
  chained_extra_turns: string[];
  combos: { category: 'early_game' | 'late_game'; cards: string[] }[];
}

/** The Forge lists file in `dataDir`, or null when it is absent; malformed data throws. */
export function loadForgeLists(dataDir: string): ForgeLists | null;
