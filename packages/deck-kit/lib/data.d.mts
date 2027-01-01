// Type declarations for the kit modules the API imports (#607). Runtime stays plain ESM.
export interface KitCard {
  oracle_id?: string | null;
  name: string;
  edhrec_rank?: number | null;
}

export function loadCards(dataDir?: string): Promise<KitCard[]>;
export function parseCards(text: string, file: string): KitCard[];

export interface OracleTagData {
  source: string;
  updated_at: string | null;
  tags: Map<string, Set<string>>;
  unreviewedTutors: Set<string>;
}

/** The oracle tags in `dataDir`, or null when absent; malformed data throws. */
export function loadOracleTags(dataDir?: string): Promise<OracleTagData | null>;
