export type DeckDataSourceStatus = {
  source: "cards" | "tags" | "refs" | "forge-lists" | "boosters" | "rulings";
  status: "updated" | "kept" | "missing" | "not-installed";
};

export function fetchOracleCardData(options: {
  dataDir: string;
  headers: HeadersInit;
  signal?: AbortSignal;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}): Promise<DeckDataSourceStatus[]>;
