// Typed app contract for the deck-kit adapter (#607). The kit is plain ESM, so
// this is the only result shape the API promises to its callers.

import { z } from "zod";

export type DeckKitEntrySection = "commander" | "main" | "sideboard" | "maybeboard" | "companion";

export interface DeckKitEntryInput {
  inputName: string;
  quantity: number;
  section?: DeckKitEntrySection;
}

export type DeckKitAnalyzeInput =
  | { listText: string; entries?: never; profileId: string; cardDataDir: string }
  | { entries: readonly DeckKitEntryInput[]; listText?: never; profileId: string; cardDataDir: string };

export interface DeckKitPins {
  kit: { libSha256: string };
  cardData: { sha256: string };
  profile: { id: string; version: string | null; hash: string };
}

export interface DeckKitPreconMetric {
  key: string;
  label: string;
  value: number | null;
  pass: boolean | null;
  status: string;
  note?: string;
  target?: string;
}

export type DeckKitGapKind =
  | "unknown-card"
  | "unclassified-mana-source"
  | "unclassified-mana-demand"
  | "conditional-mana-source"
  | "unknown-color-identity"
  | "unchecked-bracket-rule"
  | "unreviewed-precon-metric"
  | "unknown-precon-metric";

/** One recorded data gap (#1113). Developer-only: never shown to users (D127). */
export interface DeckKitGap {
  kind: DeckKitGapKind;
  name: string;
  reason: string;
  source: string;
}

export interface DeckKitAnalysis {
  commanders: string[];
  colorIdentity: string[] | null;
  total: number;
  unknownCards: number;
  unknownNames: string[];
  lands: number;
  spellLands: number;
  nonlandAverageMv: number | null;
  nonlandMvCards: number;
  counts: {
    commanders: string[];
    nonland: number;
    types: Record<string, number>;
    rarities: Record<string, number>;
  };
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
  // A current Commander Spellbook find-my-combos result covers this list.
  combosKnown: boolean;
  // Additive (#1113): optional so existing fixtures keep compiling; the API always sets it.
  gaps?: DeckKitGap[];
}

export type DeckKitAnalyzeResult =
  | { status: "ok"; analysis: DeckKitAnalysis; pins: DeckKitPins }
  | { status: "missing-card-cache" }
  | { status: "ambiguous-card"; cards: { name: string; matches: string[] }[] }
  | { status: "unsupported-profile"; profileId: string };

export type DeckKitManaColor = "W" | "U" | "B" | "R" | "G";

export interface DeckKitManaSource {
  name: string;
  quantity: number;
  mv: number | null;
}

export interface DeckKitManaDemand {
  cards: { name: string; turn: number; probability: number | null }[];
  checked: number;
  on_time: number;
}

export interface DeckKitManaLedger {
  colors: Partial<
    Record<
      DeckKitManaColor,
      {
        landSources: number;
        lands: DeckKitManaSource[];
        fetches: DeckKitManaSource[];
        early: DeckKitManaSource[];
        restricted: DeckKitManaSource[];
      }
    >
  >;
  by_cast_turn: Partial<Record<DeckKitManaColor, Partial<Record<1 | 2, DeckKitManaDemand>>>>;
  target: number;
  model: string;
  identityKnown: boolean;
  inputNames: Record<string, string>;
  unknownNames: string[];
  conditionalSources: string[];
  unclassifiedSources: string[];
  unclassifiedDemand: string[];
}

export type DeckKitManaResult =
  | { status: "ok"; ledger: DeckKitManaLedger; pins: DeckKitPins }
  | Exclude<DeckKitAnalyzeResult, { status: "ok" }>;

export interface DeckKitBracketRule {
  id: string;
  label: string;
  status: string;
  detail: string;
  source?: string;
}

export interface DeckKitBracketLevel {
  number: number;
  status: "flagged" | "confirmed" | "possible";
  rules: DeckKitBracketRule[];
}

/** One firm bracket for every deck (#1099). Unknowns lower `confidence`; they never make `bracket` unknown. */
export interface DeckKitBracketFirm {
  bracket: number;
  confidence: "high" | "medium" | "low";
  reasons: string[];
  unchecked: string[];
}

/** Deterministic estimated win turn, model `win-turn-v1` (#1099). `turn` is always a number. */
export interface DeckKitWinTurn {
  model: string;
  calibrated: boolean;
  turn: number;
  early: number;
  late: number;
  confidence: "high" | "medium" | "low";
  missing: string[];
  components: { signal: string; turns: number; detail: string }[];
}

/** Card names behind each bracket count (#1407). A list the kit cannot name is absent, never a placeholder. */
export interface DeckKitBracketCountCards {
  fastMana?: string[];
  tutors?: string[];
  massLandDenial?: string[];
  extraTurns?: string[];
  combos?: string[];
}

/** One combo in the deck: its named cards, what it does in our own words and whether it needs one more card. */
export interface DeckKitBracketCombo {
  cards: string[];
  result?: string;
  needsMore?: true;
}

export interface DeckKitBracket {
  low: number;
  high: number;
  text: string;
  verdict: { status: "known" | "unknown"; unchecked: string[] };
  basis: string;
  unknowns: string[];
  warpReasons: string[];
  levels: DeckKitBracketLevel[];
  gameChangers: { name: string; quantity: number }[];
  sources: { name: string; date: string | null }[];
  // Additive (#1175): a firm mass-land-denial/land-interference copy count; absent when the analysis cannot say.
  massLandDenialCount?: number;
  // Additive (#1145): firm counts for the app summary; each is absent when its check is incomplete.
  extraTurnCount?: number;
  twoCardComboCount?: number;
  // Additive (#1407): names for the cards behind those counts; absent when the kit cannot name them.
  countCards?: DeckKitBracketCountCards;
  // Additive (#2425): plain sentences for what decides the bracket, and the combos behind the combo count.
  why?: string[];
  combos?: DeckKitBracketCombo[];
  // Additive (#1099): optional so existing consumers and fixtures keep compiling; the API always sets them.
  firm?: DeckKitBracketFirm;
  rulesVersion?: string;
  winTurn?: DeckKitWinTurn;
}

export type DeckKitBracketResult =
  | {
      status: "ok";
      bracket: DeckKitBracket;
      pins: DeckKitPins;
      bracketAt?: string;
      identityStale?: true;
      needsStore?: true;
    }
  | Exclude<DeckKitAnalyzeResult, { status: "ok" }>;

export type DeckKitTableFitArea = "massLandDenial" | "chainedExtraTurns" | "combos" | "stax" | "freeInteraction";

export interface DeckKitTableFitRow {
  area: DeckKitTableFitArea;
  preference: "neutral" | "avoid" | "prefer";
  /** Evidence count; null when the analysis cannot say (never a zero stand-in). */
  count: number | null;
  /** Named cards; null when only a count (or nothing) exists, so the UI says the cards aren't named. */
  cards: { name: string; quantity: number }[] | null;
  /** conflict: avoid and a known count above 0. fits: known, no conflict. unknown: a stated preference without evidence. neutral: no preference. */
  status: "conflict" | "fits" | "unknown" | "neutral";
  detail: string;
}

export interface DeckKitSocialFlagRow {
  name: string;
  quantity: number;
  flag: "stax_lock" | "fast_combo" | "long_turn" | "mass_land_denial" | "theft";
  evidence: string;
  source: string;
  date: string;
}

export interface DeckKitTableFit {
  areas: DeckKitTableFitRow[];
  /** Deck cards named in the policy's excluded list; each is a conflict. */
  excluded: string[];
  flags: DeckKitSocialFlagRow[];
  /** Never "clear": a reviewed row is advisory evidence, anything else is unknown. */
  timing: {
    longTurns: { status: "unknown" | "advisory"; rows: DeckKitSocialFlagRow[] };
    earlyCombo: { status: "unknown" | "advisory"; rows: DeckKitSocialFlagRow[] };
  };
}

export type DeckKitTableFitResult =
  | { status: "ok"; tableFit: DeckKitTableFit; pins: DeckKitPins }
  | Exclude<DeckKitAnalyzeResult, { status: "ok" }>;

export interface DeckKitProposal {
  id: string;
  status: "checked" | "provisional";
  cut: {
    name: string;
    quantity: number;
    /** The deck entry's exact printing, else the API's default printing for the cut card. */
    printingId?: string;
  };
  add: {
    name: string;
    oracleId: string | null;
    priceUsd: string | null;
    /** Default printing (most recent basic one) added by the API; absent when the catalog has none. */
    printingId?: string;
  };
  target: { label: string; before: number | null; after: number | null; improved: boolean } | null;
  /** Plain summary of a confirmed improvement, or null when no summary is supported. */
  reasonSummary?: string | null;
  rationale: string[];
  provisionalReasons: string[];
}

export type DeckKitProposalsResult =
  | { status: "ok"; proposals: DeckKitProposal[]; pins: DeckKitPins }
  | Exclude<DeckKitAnalyzeResult, { status: "ok" }>;

export interface DeckKitBuildTake {
  id: string;
  profile: string;
  status: "complete" | "provisional";
  cards: { name: string; quantity: number; oracleId: string | null; owned: number | null }[];
  open: string[];
  bracket: { requested: number | null; status: string; reason: string | null };
  newCards: {
    cards: { name: string; quantity: number; priceUsd: number | null }[];
    totalUsd: number | null;
  } | null;
}

export type DeckKitBuildResult =
  | { status: "ok"; takes: DeckKitBuildTake[]; pins: DeckKitPins }
  | Exclude<DeckKitAnalyzeResult, { status: "ok" }>;

const wishAmountSchema = z
  .number()
  .min(0.01)
  .max(100000)
  .refine((value) => Number.isFinite(value) && Number(value.toFixed(2)) === value);
const wishListSchema = z.array(z.string().trim().min(1).max(200)).max(20);

const landCountSchema = z.number().int().min(20).max(50);
const averageManaValueSchema = z.number().min(1.5).max(5);
const uniqueWishList = <T extends z.ZodType>(schema: T) =>
  z.array(schema).refine((values) => new Set(values).size === values.length, "Values must be unique");
const cardTypesWishSchema = uniqueWishList(
  z.enum(["creature", "artifact", "enchantment", "instant", "sorcery", "planeswalker", "battle", "kindred"]),
);
const raritiesWishSchema = uniqueWishList(z.enum(["common", "uncommon", "rare", "mythic", "special", "bonus"]));
const amountLimits = { ramp: 36, draw: 32, removal: 26, wipes: 12, tutors: 20 } as const;
const amountSchema = z
  .strictObject({
    job: z.enum(["ramp", "draw", "removal", "wipes", "tutors"]),
    min: z.number().int().min(0).max(36).optional(),
    max: z.number().int().min(0).max(36).optional(),
  })
  .superRefine((amount, context) => {
    const limit = amountLimits[amount.job];
    if (amount.min == null && amount.max == null) {
      context.addIssue({ code: "custom", path: ["min"], message: "An amount needs a minimum or a maximum" });
    }
    if (amount.job === "tutors" && amount.min != null) {
      context.addIssue({ code: "custom", path: ["min"], message: "Tutors take only a maximum" });
    }
    for (const key of ["min", "max"] as const) {
      const value = amount[key];
      if (value != null && value > limit) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: `The ${key} for ${amount.job} must be at most ${limit}`,
        });
      }
    }
    if (amount.min != null && amount.max != null && amount.min > amount.max) {
      context.addIssue({ code: "custom", path: ["max"], message: "The maximum must be at least the minimum" });
    }
  });
const amountsSchema = z
  .array(amountSchema)
  .refine((values) => new Set(values.map(({ job }) => job)).size === values.length, "Each job can be set once");
const typeAmountLimits: Partial<Record<string, number>> = {
  creatures: 55,
  artifacts: 45,
  enchantments: 35,
  instants: 35,
  sorceries: 30,
  spells: 45,
  planeswalkers: 15,
  counterspells: 25,
  "mana-rocks": 25,
  "sac-outlets": 20,
};
const typeAmountLimit = (type: string) => typeAmountLimits[type] ?? 45;
const typeAmountsSchema = z
  .array(
    z
      .strictObject({
        type: z
          .string()
          .max(30)
          .regex(/^[a-z](?:[a-z '-]*[a-z])?$/, "Type must be today's word or a lower-case creature type name"),
        min: z.number().int().nonnegative().optional(),
        max: z.number().int().nonnegative().optional(),
      })
      .superRefine(({ type, min, max }, context) => {
        if (min == null && max == null) {
          context.addIssue({ code: "custom", path: ["min"], message: "An amount needs a minimum or a maximum" });
        }
        if (min != null && max != null && min > max) {
          context.addIssue({ code: "custom", path: ["max"], message: "The maximum must be at least the minimum" });
        }
        for (const [key, value] of [
          ["min", min],
          ["max", max],
        ] as const) {
          if (value != null && value > typeAmountLimit(type)) {
            context.addIssue({
              code: "custom",
              path: [key],
              message: `The ${key} for ${type} must be at most ${typeAmountLimit(type)}`,
            });
          }
        }
      }),
  )
  .refine((values) => new Set(values.map(({ type }) => type)).size === values.length, "Each type can be set once");
const landCountsInOrder = ({ minLands, maxLands }: { minLands?: number | null; maxLands?: number | null }) =>
  minLands == null || maxLands == null || minLands <= maxLands;
const landCountsIssue = { path: ["maxLands"], message: "The maximum land count must be at least the minimum" };

export const deckKitBuildWishesSchema = z
  .strictObject({
    maxTotal: wishAmountSchema.optional(),
    maxPerCard: wishAmountSchema.optional(),
    themes: wishListSchema.optional(),
    avoid: wishListSchema.optional(),
    keep: wishListSchema.optional(),
    exclude: wishListSchema.optional(),
    noGos: wishListSchema.optional(),
    minLands: landCountSchema.optional(),
    maxLands: landCountSchema.optional(),
    maxAverageManaValue: averageManaValueSchema.optional(),
    onlyTypes: cardTypesWishSchema.optional(),
    leaveOutTypes: cardTypesWishSchema.optional(),
    rarities: raritiesWishSchema.optional(),
    amounts: amountsSchema.optional(),
    typeAmounts: typeAmountsSchema.optional(),
  })
  .refine(landCountsInOrder, landCountsIssue);
export type DeckKitBuildWishes = z.infer<typeof deckKitBuildWishesSchema>;

export const deckKitReadRequestInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(500),
  openDeck: z.boolean(),
});
export type DeckKitReadRequestInput = z.infer<typeof deckKitReadRequestInputSchema>;

export const deckKitBuildRequestSchema = z
  .strictObject({
    deck: z.enum(["new", "open"]),
    commanders: z
      .array(z.strictObject({ name: z.string().trim().min(1).max(500), oracleId: z.string().min(1) }))
      .max(2),
    pool: z.enum(["any", "collection"]),
    bracket: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).nullable(),
    maxTotal: z.number().finite().nullable(),
    maxPerCard: z.number().finite().nullable(),
    themes: z.array(z.string()),
    avoid: z.array(z.string()),
    keep: z.array(z.string()),
    exclude: z.array(z.string()),
    noGos: z.array(z.string()),
    minLands: landCountSchema.nullable(),
    maxLands: landCountSchema.nullable(),
    maxAverageManaValue: averageManaValueSchema.nullable(),
    onlyTypes: cardTypesWishSchema,
    leaveOutTypes: cardTypesWishSchema,
    rarities: raritiesWishSchema,
    amounts: amountsSchema,
    typeAmounts: typeAmountsSchema.optional(),
  })
  .refine(landCountsInOrder, landCountsIssue)
  .superRefine((request, context) => {
    if (request.deck === "new" && request.commanders.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["commanders"],
        message: "A new deck needs a commander",
      });
    }
  });
export type DeckKitBuildRequest = z.infer<typeof deckKitBuildRequestSchema>;

export const deckKitReadRequestQuestionSchema = z.strictObject({
  message: z.string().min(1),
  commanderPrompt: z.string().min(1).optional(),
  choices: z.array(z.strictObject({ label: z.string().min(1), text: z.string().min(1) })),
});
export type DeckKitReadRequestQuestion = z.infer<typeof deckKitReadRequestQuestionSchema>;

export const deckKitReadRequestResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), request: deckKitBuildRequestSchema }),
  z.strictObject({ status: z.literal("question"), questions: z.array(deckKitReadRequestQuestionSchema).min(1).max(3) }),
  z.strictObject({ status: z.literal("missing-card-cache") }),
]);
export type DeckKitReadRequestResult = z.infer<typeof deckKitReadRequestResultSchema>;
