export function isRequestCommander(card: import("./data.mjs").KitCard): boolean;
export function normalizeName(name: unknown): string;
export function cardNames(card: import("./data.mjs").KitCard): string[];
export function commandersMayPair(
  cards: readonly import("./data.mjs").KitCard[],
  firstName: string,
  secondName: string,
): boolean;

export interface DeckRequestQuestion {
  code: string;
  message: string;
  span?: { start: number; end: number; text?: string };
  options?: string[];
  amountEdits?: (DeckRequestSpan & { prefix?: string; suffix?: string })[];
}
export interface DeckRequestSpan {
  start: number;
  end: number;
  text?: string;
}
export interface DeckRequestFields {
  schema_version?: number;
  intent?: string | null;
  format?: string | null;
  commanders?: string[];
  deck?: string | null;
  pool?: { kind: string; path: string | null } | null;
  owned?: string | null;
  budget?: { maxPerCard: number | null; maxTotal: number | null } | null;
  themes?: { plan: unknown; preferred: string[]; avoid: string[] } | null;
  complexity?: Record<string, unknown> & {
    roleCounts?: Partial<Record<"ramp" | "draw" | "removal" | "wipes" | "tutors", { min?: number; max?: number }>>;
    typeCounts?: Partial<Record<string, { min?: number; max?: number }>>;
  };
  keep?: string[];
  fun?: string[];
  bracket?: number | null;
  noGos?: string[];
  socialPolicy?: Record<string, unknown>;
  socialPreferences?: unknown[];
  diversity?: unknown;
  seed?: string | number | null;
  roles?: string | null;
  playbooks?: string | null;
  suggest?: { limit: number | null; candidates: string[] };
  variants?: unknown;
}
export interface ParseDeckRequestResult {
  status: string;
  valid: boolean;
  request: DeckRequestFields | null;
  partial_request: DeckRequestFields | null;
  questions: DeckRequestQuestion[];
  unparsed: DeckRequestSpan[];
  colour_identity: string | null;
  colour_span: DeckRequestSpan | null;
  recognized: { start: number; end: number; kind: string }[];
}
export function parseDeckRequest(
  text: string,
  options?: { cards?: unknown[]; context?: unknown; openDeck?: boolean },
): ParseDeckRequestResult;
export function normalizeDeckRequest(input: unknown): DeckRequestFields;
export function describeColours(identity: string): string;
export function isColourWord(word: string): boolean;
export function resolveDeckTextThemeTerm(value: string): string | null;
