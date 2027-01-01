import { z } from "zod";
import { colorSchema } from "./cards.js";
import { type DeckEntry, type DeckVersion, deckFormatLabels, deckVersionSchema } from "./decks.js";
import {
  dateSchema,
  nonEmptyTextSchema,
  oracleIdSchema,
  sha256Schema,
  snapshotIdSchema,
  timestampSchema,
} from "./values.js";

const uniqueValues = <T extends z.ZodType>(valueSchema: T, max = 50) =>
  z
    .array(valueSchema)
    .max(max)
    .refine((values) => new Set(values).size === values.length, "Values must be unique");

const uniqueColorsSchema = z
  .array(colorSchema)
  .max(5)
  .refine((values) => new Set(values).size === values.length, "Colors must be unique");

const basicLandTypeSchema = z.enum(["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"]);
const unsupportedReasonSchema = z.enum(["incomplete-characteristics", "unmodeled-rule", "unsupported-card-type"]);

// Sourced facts may be unknown or outside the current evaluator's supported
// contract. Neither state may be silently treated as a legal fact.
export const legalityFactSchema = <T extends z.ZodType>(valueSchema: T) =>
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("known"), value: valueSchema }).strict(),
    z
      .object({
        state: z.literal("unknown"),
        reason: z.enum(["not-in-source", "not-applicable", "unresolved"]),
        detail: z.string().trim().min(1).max(500).optional(),
      })
      .strict(),
    z
      .object({
        state: z.literal("unsupported"),
        reason: unsupportedReasonSchema,
        detail: z.string().trim().min(1).max(500).optional(),
      })
      .strict(),
  ]);

export const commanderCompanionPredicateInputsSchema = z
  .object({
    manaValue: legalityFactSchema(z.number().finite().nonnegative()),
    manaCosts: legalityFactSchema(z.array(z.string().max(500)).min(1).max(21)),
    typeLines: legalityFactSchema(z.array(nonEmptyTextSchema.max(500)).min(1).max(21)),
    oracleTexts: legalityFactSchema(z.array(z.string().max(20_000)).min(1).max(21)),
    companionCondition: legalityFactSchema(z.string().max(20_000).nullable()),
  })
  .strict();

export type CommanderCompanionPredicateInputs = z.infer<typeof commanderCompanionPredicateInputsSchema>;

const sourceKindSchema = z.enum([
  "commander-format-page",
  "rules-index",
  "comprehensive-rules",
  "banned-restricted-list",
  "scryfall-oracle-cards",
]);

export const commanderRulesSourceSchema = z
  .object({
    kind: sourceKindSchema,
    url: z.url(),
    retrievedAt: timestampSchema,
    declaredEffectiveDate: dateSchema,
    contentSha256: sha256Schema,
  })
  .strict();

export type CommanderRulesSource = z.infer<typeof commanderRulesSourceSchema>;

const wizardSourceKinds = [
  "commander-format-page",
  "rules-index",
  "comprehensive-rules",
  "banned-restricted-list",
] as const;

/**
 * A reviewed Commander profile pins its four Wizards pages; a Scryfall-derived profile
 * pins exactly one complete `oracle_cards` bulk file. Another format pins whichever
 * sources state its rules. All must declare one date.
 */
export function validateCommanderRulesProfileSources(
  sources: readonly CommanderRulesSource[],
  effectiveDate: string,
  context: z.RefinementCtx,
  path: (string | number)[] = ["sources"],
  format = "commander-paper-multiplayer",
): void {
  const kinds = new Set(sources.map((source) => source.kind));
  if (kinds.has("scryfall-oracle-cards")) {
    if (sources.length !== 1) {
      context.addIssue({
        code: "custom",
        path,
        message: "A Scryfall-derived profile pins exactly one oracle_cards source",
      });
    }
  } else if (format === "commander-paper-multiplayer") {
    if (sources.length !== 4) {
      context.addIssue({
        code: "custom",
        path,
        message: "A reviewed Wizards profile pins exactly four source kinds",
      });
    }
    for (const kind of wizardSourceKinds) {
      if (!kinds.has(kind)) {
        context.addIssue({ code: "custom", path, message: `Missing ${kind} source` });
      }
    }
  }
  if (sources.some((source) => source.declaredEffectiveDate !== effectiveDate)) {
    context.addIssue({
      code: "custom",
      path,
      message: "Every pinned rules source must declare the profile effective date",
    });
  }
}

/** Exactly `exact` cards, or a range whose null `max` means no upper limit. */
export const deckSizeRuleSchema = z.union([
  z.object({ exact: z.number().int().positive().max(10_000) }).strict(),
  z
    .object({
      min: z.number().int().positive().max(10_000),
      max: z.number().int().positive().max(10_000).nullable(),
    })
    .strict()
    .refine((size) => size.max === null || size.max > size.min, "Maximum deck size must be above the minimum"),
]);

/** Copies of one card a deck may hold; null is unbounded. */
const copyLimitSchema = z.number().int().positive().max(10_000).nullable();

/**
 * The rule block of a format profile. `not-allowed` means the format has no sideboard, so cards on that
 * board are outside every check (#1555); only an allowed sideboard is counted and checked.
 */
export const formatRulesSchema = z
  .object({
    deckSize: legalityFactSchema(deckSizeRuleSchema),
    copyLimit: legalityFactSchema(copyLimitSchema),
    sideboard: legalityFactSchema(
      z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("not-allowed") }).strict(),
        z.object({ kind: z.literal("allowed"), maximum: z.number().int().nonnegative().max(10_000) }).strict(),
      ]),
    ),
    /** Absent means the format has no commander concept. */
    commander: legalityFactSchema(
      z
        .object({
          required: z.boolean(),
          min: z.number().int().positive().max(10),
          max: z.number().int().positive().max(10),
          colorIdentity: z.boolean(),
        })
        .strict()
        .refine((commander) => commander.max >= commander.min, "Maximum commanders must not be below the minimum"),
    ).optional(),
  })
  .strict();

export type FormatRules = z.infer<typeof formatRulesSchema>;

/**
 * The format a rules profile states rules for, such as `commander-paper-multiplayer`. The same check guards the
 * stored profile tables. A deck without a format has no rules, so its `no-format` value never names a profile.
 */
export const rulesFormatSchema = z
  .string()
  .regex(/^[a-z0-9-]{1,100}$/, "A rules format is 1 to 100 lowercase letters, digits or hyphens")
  .refine((format) => format !== "no-format", "A deck without a format has no rules profile");

const notInProfile = { state: "unknown", reason: "not-in-source" } as const;

// A profile is immutable input to evaluation. A later rules or banned-list
// change must be represented by a new profile rather than changing this value
// in place or fetching a live source during a deck check.
export const commanderRulesProfileSchema = z
  .object({
    schemaVersion: z.literal(1),
    profileId: nonEmptyTextSchema.max(100),
    format: rulesFormatSchema,
    effectiveDate: dateSchema,
    updatePolicy: z.literal("new-profile-on-source-change"),
    sources: z.array(commanderRulesSourceSchema).min(1).max(4),
    bannedOracleIds: legalityFactSchema(uniqueValues(oracleIdSchema, 100_000)),
    companionBannedOracleIds: legalityFactSchema(uniqueValues(oracleIdSchema, 100_000)),
    /** For formats that ban a card only as a commander; no finding reads it yet. */
    bannedAsCommanderOracleIds: legalityFactSchema(uniqueValues(oracleIdSchema, 100_000)).optional(),
    // An absent rule is Unknown, never a pass.
    deckSize: formatRulesSchema.shape.deckSize.default(notInProfile),
    copyLimit: formatRulesSchema.shape.copyLimit.default(notInProfile),
    sideboard: formatRulesSchema.shape.sideboard.default(notInProfile),
    commander: formatRulesSchema.shape.commander,
  })
  .strict()
  .superRefine((profile, context) => {
    validateCommanderRulesProfileSources(profile.sources, profile.effectiveDate, context, ["sources"], profile.format);
  });

export type CommanderRulesProfile = z.infer<typeof commanderRulesProfileSchema>;

export const commanderPairingMarkerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("partner") }).strict(),
  // "Partner—Survivors" style keyed partner: pairs on the lowercase key, while
  // label keeps the source's printed casing for display.
  z
    .object({
      kind: z.literal("partner-keyed"),
      key: nonEmptyTextSchema.max(200),
      label: nonEmptyTextSchema.max(200).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("friends-forever") }).strict(),
  z.object({ kind: z.literal("partner-with"), targetEnglishName: nonEmptyTextSchema.max(500) }).strict(),
  z.object({ kind: z.literal("choose-a-background") }).strict(),
  z.object({ kind: z.literal("background") }).strict(),
  z.object({ kind: z.literal("doctors-companion") }).strict(),
  // Derived only from a complete source-backed type line. "The Doctor" is a
  // legendary creature whose only creature types are Time Lord and Doctor.
  z.object({ kind: z.literal("doctor") }).strict(),
]);

export type CommanderPairingMarker = z.infer<typeof commanderPairingMarkerSchema>;

export const commanderCardFactsSchema = z
  .object({
    schemaVersion: z.literal(1),
    oracleId: oracleIdSchema,
    englishName: nonEmptyTextSchema.max(500),
    // This is exact English source metadata. It is not normalized for
    // punctuation, case, localized names, or fuzzy matching.
    interchangeableNames: legalityFactSchema(uniqueValues(nonEmptyTextSchema.max(500)).min(1)),
    colorIdentity: legalityFactSchema(uniqueColorsSchema),
    commanderEligibility: legalityFactSchema(z.boolean()),
    isBasicLand: legalityFactSchema(z.boolean()),
    basicLandTypes: legalityFactSchema(uniqueValues(basicLandTypeSchema)),
    pairing: legalityFactSchema(z.array(commanderPairingMarkerSchema).max(10)),
    // `default` defers to the profile's copy limit; `explicit` is the card's own printed permission.
    copyLimit: legalityFactSchema(
      z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("default") }).strict(),
        z.object({ kind: z.literal("explicit"), maximum: copyLimitSchema }).strict(),
      ]),
    ),
    preGameChoice: legalityFactSchema(z.enum(["none", "required"])),
    companionPredicateInputs: commanderCompanionPredicateInputsSchema,
    sourceSnapshotId: snapshotIdSchema,
  })
  .strict()
  .superRefine((facts, context) => {
    if (facts.interchangeableNames.state === "known" && !facts.interchangeableNames.value.includes(facts.englishName)) {
      context.addIssue({
        code: "custom",
        path: ["interchangeableNames"],
        message: "Interchangeable names must include the canonical English name",
      });
    }
  });

export type CommanderCardFacts = z.infer<typeof commanderCardFactsSchema>;

export const commanderLegalityStateSchema = z.enum(["legal", "illegal", "unknown", "unsupported"]);
export type CommanderLegalityState = z.infer<typeof commanderLegalityStateSchema>;

export const commanderLegalityReasonSchema = z.enum([
  "format-mismatch",
  "commander-count",
  "commander-quantity",
  "commander-eligibility",
  "commander-pairing",
  "commander-pairing-unknown",
  "commander-pairing-unsupported",
  "deck-size",
  "sideboard-size",
  "companion-count",
  "companion-quantity",
  "companion-identity",
  "companion-identity-unknown",
  "companion-identity-unsupported",
  "companion-profile-restriction",
  "companion-profile-restriction-unknown",
  "companion-profile-restriction-unsupported",
  "companion-name-conflict",
  "companion-name-conflict-unknown",
  "companion-name-conflict-unsupported",
  "companion-color-identity",
  "companion-color-identity-unknown",
  "companion-color-identity-unsupported",
  "companion-condition",
  "companion-condition-unknown",
  "companion-condition-unsupported",
  "card-facts-unknown",
  "card-facts-unsupported",
  "name-equivalence",
  "name-equivalence-unknown",
  "name-equivalence-unsupported",
  "copy-permission-unknown",
  "copy-permission-unsupported",
  "pre-game-choice-unknown",
  "pre-game-choice-unsupported",
  "catalog-snapshot-mismatch",
  "banned-list-unknown",
  "banned-list-unsupported",
  "banned-card",
  "copy-limit",
  "not-legal-in-format",
  "card-legality-unknown",
  "color-identity",
  "color-identity-unknown",
  "color-identity-unsupported",
  "basic-land-mana",
  "basic-land-mana-unknown",
  "basic-land-mana-unsupported",
]);

export type CommanderLegalityReason = z.infer<typeof commanderLegalityReasonSchema>;

export const commanderLegalityFindingSchema = z
  .object({
    state: commanderLegalityStateSchema,
    reason: commanderLegalityReasonSchema,
    profileId: nonEmptyTextSchema.max(100),
    scope: z.enum(["deck", "commander", "card"]),
    oracleId: oracleIdSchema.optional(),
    detail: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export type CommanderLegalityFinding = z.infer<typeof commanderLegalityFindingSchema>;

export const commanderLegalityResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    state: commanderLegalityStateSchema,
    profileId: nonEmptyTextSchema.max(100),
    effectiveDate: dateSchema,
    catalogSnapshotId: snapshotIdSchema,
    factsSnapshotId: snapshotIdSchema.optional(),
    /** The effective date is Scryfall's bulk `updated_at` data date, not a Wizards rules date. */
    scryfallDataDate: z.boolean().optional(),
    /** Date of the installed card data whose per-card legalities were checked. */
    cardDataDate: dateSchema.optional(),
    /** The profile's deck-size rule; absent only on results stored before profiles carried it. */
    deckSize: formatRulesSchema.shape.deckSize.optional(),
    findings: z.array(commanderLegalityFindingSchema).min(1),
  })
  .strict();

export type CommanderLegalityResult = z.infer<typeof commanderLegalityResultSchema>;

const basicLandColor: Record<z.infer<typeof basicLandTypeSchema>, "W" | "U" | "B" | "R" | "G" | null> = {
  Plains: "W",
  Island: "U",
  Swamp: "B",
  Mountain: "R",
  Forest: "G",
  Wastes: null,
};

function finding(
  profile: CommanderRulesProfile,
  state: CommanderLegalityState,
  reason: CommanderLegalityReason,
  scope: CommanderLegalityFinding["scope"],
  options: { oracleId?: string; detail?: string } = {},
): CommanderLegalityFinding {
  return commanderLegalityFindingSchema.parse({
    state,
    reason,
    profileId: profile.profileId,
    scope,
    ...options,
  });
}

function unsupportedOrUnknown(
  profile: CommanderRulesProfile,
  fact: { state: "unknown" | "unsupported"; detail?: string },
  scope: CommanderLegalityFinding["scope"],
  reason: { unknown: CommanderLegalityReason; unsupported: CommanderLegalityReason },
  oracleId?: string,
): CommanderLegalityFinding {
  return finding(profile, fact.state, reason[fact.state], scope, { oracleId, detail: fact.detail });
}

function addFactAvailabilityFinding(
  profile: CommanderRulesProfile,
  facts: CommanderCardFacts | undefined,
  oracleId: string,
  findings: CommanderLegalityFinding[],
): facts is CommanderCardFacts {
  if (facts) return true;
  findings.push(
    finding(profile, "unknown", "card-facts-unknown", "card", {
      oracleId,
      detail: "No source-backed Commander facts were supplied for this Oracle identity.",
    }),
  );
  return false;
}

function knownIdentity(entry: DeckEntry): CommanderCardFacts["oracleId"] | undefined {
  return entry.identity.state === "known" ? entry.identity.oracleId : undefined;
}

function playableEntries(version: DeckVersion): DeckEntry[] {
  return version.entries.filter((entry) => entry.board === "commander" || entry.board === "mainboard");
}

function sumQuantity(entries: DeckEntry[]): number {
  return entries.reduce((total, entry) => total + entry.quantity, 0);
}

function summarize(findings: CommanderLegalityFinding[]): CommanderLegalityState {
  if (findings.some((result) => result.state === "illegal")) return "illegal";
  if (findings.some((result) => result.state === "unsupported")) return "unsupported";
  if (findings.some((result) => result.state === "unknown")) return "unknown";
  return "legal";
}

type OrdinaryCompanionKind =
  | "gyruda"
  | "jegantha"
  | "kaheera"
  | "keruga"
  | "lurrus"
  | "lutri"
  | "obosh"
  | "umori"
  | "yorion"
  | "zirda";

const ordinaryCompanions: Record<string, { kind: OrdinaryCompanionKind; condition: string }> = {
  "Gyruda, Doom of Depths": {
    kind: "gyruda",
    condition: "Your starting deck contains only cards with even mana values.",
  },
  "Jegantha, the Wellspring": {
    kind: "jegantha",
    condition: "No card in your starting deck has more than one of the same mana symbol in its mana cost.",
  },
  "Kaheera, the Orphanguard": {
    kind: "kaheera",
    condition: "Each creature card in your starting deck is a Cat, Elemental, Nightmare, Dinosaur, or Beast card.",
  },
  "Keruga, the Macrosage": {
    kind: "keruga",
    condition: "Your starting deck contains only cards with mana value 3 or greater and land cards.",
  },
  "Lurrus of the Dream-Den": {
    kind: "lurrus",
    condition: "Each permanent card in your starting deck has mana value 2 or less.",
  },
  "Lutri, the Spellchaser": {
    kind: "lutri",
    condition: "Each nonland card in your starting deck has a different name.",
  },
  "Obosh, the Preypiercer": {
    kind: "obosh",
    condition: "Your starting deck contains only cards with odd mana values and land cards.",
  },
  "Umori, the Collector": {
    kind: "umori",
    condition: "Each nonland card in your starting deck shares a card type.",
  },
  "Yorion, Sky Nomad": {
    kind: "yorion",
    condition: "Your starting deck contains at least twenty cards more than the minimum deck size.",
  },
  "Zirda, the Dawnwaker": {
    kind: "zirda",
    condition: "Each permanent card in your starting deck has an activated ability.",
  },
};

type ResolvedStartingDeckCard = { entry: DeckEntry; facts: CommanderCardFacts };
type CompanionPredicateResult = {
  state: "legal" | "illegal" | "unknown" | "unsupported";
  detail: string;
};
type CompanionPredicateUnavailable = {
  state: "unknown" | "unsupported";
  detail: string;
};
type PredicateFact<T> = { state: "known"; value: T } | { state: "unknown" | "unsupported"; detail?: string };

function resolveStartingDeckCards(
  entries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
): { state: "known"; cards: ResolvedStartingDeckCard[] } | CompanionPredicateUnavailable {
  const cards: ResolvedStartingDeckCard[] = [];
  for (const entry of entries) {
    const oracleId = knownIdentity(entry);
    if (!oracleId) {
      return {
        state: "unknown",
        detail: "A starting-deck identity is unresolved, so the Companion condition cannot be decided.",
      };
    }
    const facts = factsByOracleId.get(oracleId);
    if (!facts) {
      return {
        state: "unknown",
        detail: `No source-backed Companion predicate facts were supplied for ${entry.name}.`,
      };
    }
    cards.push({ entry, facts });
  }
  return { state: "known", cards };
}

function collectCompanionInputs<T>(
  cards: ResolvedStartingDeckCard[],
  select: (facts: CommanderCardFacts) => PredicateFact<T>,
  label: string,
): { state: "known"; values: Array<{ card: ResolvedStartingDeckCard; value: T }> } | CompanionPredicateUnavailable {
  const values: Array<{ card: ResolvedStartingDeckCard; value: T }> = [];
  for (const card of cards) {
    const fact = select(card.facts);
    if (fact.state !== "known") {
      return {
        state: fact.state,
        detail: fact.detail ?? `${card.facts.englishName} has no complete source-backed ${label}.`,
      };
    }
    values.push({ card, value: fact.value });
  }
  return { state: "known", values };
}

const cardTypeNames = [
  "Artifact",
  "Battle",
  "Conspiracy",
  "Creature",
  "Dungeon",
  "Enchantment",
  "Instant",
  "Kindred",
  "Land",
  "Phenomenon",
  "Plane",
  "Planeswalker",
  "Scheme",
  "Sorcery",
  "Vanguard",
] as const;
const permanentCardTypes = new Set(["Artifact", "Battle", "Creature", "Enchantment", "Land", "Planeswalker"]);
const basicLandSubtypes = new Set(["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"]);

function typeLineParts(typeLine: string): { types: string[]; subtypes: string[] } {
  const [typePart = "", ...subtypeParts] = typeLine.split(/\s+[—-]\s+/u);
  const typeWords = new Set(typePart.split(/\s+/u));
  return {
    types: cardTypeNames.filter((type) => typeWords.has(type)),
    subtypes: subtypeParts.join(" ").split(/\s+/u).filter(Boolean),
  };
}

function cardTypes(typeLines: string[]): Set<string> {
  return new Set(typeLines.flatMap((typeLine) => typeLineParts(typeLine).types));
}

function cardSubtypes(typeLines: string[]): Set<string> {
  return new Set(typeLines.flatMap((typeLine) => typeLineParts(typeLine).subtypes));
}

function isLandCard(typeLines: string[]): boolean {
  return cardTypes(typeLines).has("Land");
}

function isPermanentCard(typeLines: string[]): boolean {
  return [...cardTypes(typeLines)].some((type) => permanentCardTypes.has(type));
}

const activatedKeywordPattern =
  /(?:^|\n)(?:equip(?:\s|$)|fortify(?:\s|$)|(?:[a-z]+)?cycling(?:\s|$)|commander ninjutsu(?:\s|$)|ninjutsu(?:\s|$)|transmute(?:\s|$)|transfigure(?:\s|$)|unearth(?:\s|$)|level up(?:\s|$)|reinforce(?:\s|$)|scavenge(?:\s|$)|outlast(?:\s|$)|crew(?:\s|$)|embalm(?:\s|$)|eternalize(?:\s|$)|adapt(?:\s|$)|monstrosity(?:\s|$)|encore(?:\s|$)|boast(?:\s|$)|reconfigure(?:\s|$)|craft with(?:\s|$)|saddle(?:\s|$)|station(?:\s|$))/iu;

// The keyword at the start of a line is the card's own ability; text that grants it to others is not.
function hasChangeling(oracleTexts: string[]): boolean {
  return oracleTexts.some((text) => /(?:^|\n)changeling(?:[\s(,]|$)/iu.test(text));
}

function hasActivatedAbility(typeLines: string[], oracleTexts: string[]): boolean {
  if ([...cardSubtypes(typeLines)].some((subtype) => basicLandSubtypes.has(subtype))) return true;
  return oracleTexts.some((text) => text.includes(":") || activatedKeywordPattern.test(text));
}

function passingCompanionCondition(detail: string): CompanionPredicateResult {
  return { state: "legal", detail };
}

function failingCompanionCondition(detail: string): CompanionPredicateResult {
  return { state: "illegal", detail };
}

function evaluateOrdinaryCompanionCondition(
  profile: CommanderRulesProfile,
  kind: OrdinaryCompanionKind,
  cards: ResolvedStartingDeckCard[],
): CompanionPredicateResult {
  if (kind === "yorion") {
    if (profile.deckSize.state !== "known") {
      return {
        state: profile.deckSize.state,
        detail: profile.deckSize.detail ?? "The pinned profile does not state a deck size.",
      };
    }
    const size = profile.deckSize.value;
    if ("exact" in size) {
      return failingCompanionCondition(
        `Commander requires exactly ${size.exact} cards, so its starting deck cannot contain twenty cards above the format's ${size.exact}-card minimum.`,
      );
    }
    const quantity = sumQuantity(cards.map((card) => card.entry));
    const detail = `The starting deck has ${quantity} cards; twenty above the format's minimum is ${size.min + 20}.`;
    return quantity >= size.min + 20 ? passingCompanionCondition(detail) : failingCompanionCondition(detail);
  }

  if (kind === "gyruda") {
    const manaValues = collectCompanionInputs(cards, (facts) => facts.companionPredicateInputs.manaValue, "mana value");
    if (manaValues.state !== "known") return manaValues;
    const invalid = manaValues.values.find((item) => item.value % 2 !== 0);
    return invalid
      ? failingCompanionCondition(
          `${invalid.card.facts.englishName} has mana value ${invalid.value}, which is not even.`,
        )
      : passingCompanionCondition("Every card in the starting deck has an even mana value.");
  }

  if (kind === "jegantha") {
    const manaCosts = collectCompanionInputs(cards, (facts) => facts.companionPredicateInputs.manaCosts, "mana cost");
    if (manaCosts.state !== "known") return manaCosts;
    for (const item of manaCosts.values) {
      const symbols = item.value
        .flatMap((cost) => cost.match(/\{[^{}]+\}/gu) ?? [])
        .map((symbol) => symbol.toLocaleUpperCase("en-US"));
      const duplicate = symbols.find((symbol, index) => symbols.indexOf(symbol) !== index);
      if (duplicate) {
        return failingCompanionCondition(
          `${item.card.facts.englishName} repeats the exact mana symbol ${duplicate} in its mana cost.`,
        );
      }
    }
    return passingCompanionCondition("No starting-deck card repeats an exact mana symbol in its mana cost.");
  }

  const typeLines = collectCompanionInputs(cards, (facts) => facts.companionPredicateInputs.typeLines, "type line");
  if (typeLines.state !== "known") return typeLines;

  if (kind === "kaheera") {
    const allowed = new Set(["Cat", "Elemental", "Nightmare", "Dinosaur", "Beast"]);
    // Changeling is every creature type in every zone, so it satisfies the condition.
    const oracleTexts = collectCompanionInputs(
      cards,
      (facts) => facts.companionPredicateInputs.oracleTexts,
      "oracle text",
    );
    if (oracleTexts.state !== "known") return oracleTexts;
    const invalid = typeLines.values.find(
      (item, index) =>
        cardTypes(item.value).has("Creature") &&
        ![...cardSubtypes(item.value)].some((subtype) => allowed.has(subtype)) &&
        !hasChangeling(oracleTexts.values[index]!.value),
    );
    return invalid
      ? failingCompanionCondition(
          `${invalid.card.facts.englishName} is a creature card without a supported Kaheera creature type.`,
        )
      : passingCompanionCondition("Every creature card is a Cat, Elemental, Nightmare, Dinosaur, or Beast card.");
  }

  if (kind === "keruga" || kind === "lurrus" || kind === "obosh") {
    const manaValues = collectCompanionInputs(cards, (facts) => facts.companionPredicateInputs.manaValue, "mana value");
    if (manaValues.state !== "known") return manaValues;
    for (let index = 0; index < cards.length; index += 1) {
      const lines = typeLines.values[index]!.value;
      const manaValue = manaValues.values[index]!.value;
      const card = cards[index]!;
      if (kind === "keruga" && !isLandCard(lines) && manaValue < 3) {
        return failingCompanionCondition(
          `${card.facts.englishName} is a nonland card with mana value ${manaValue}, below 3.`,
        );
      }
      if (kind === "lurrus" && isPermanentCard(lines) && manaValue > 2) {
        return failingCompanionCondition(
          `${card.facts.englishName} is a permanent card with mana value ${manaValue}, above 2.`,
        );
      }
      if (kind === "obosh" && !isLandCard(lines) && manaValue % 2 !== 1) {
        return failingCompanionCondition(
          `${card.facts.englishName} is a nonland card with mana value ${manaValue}, which is not odd.`,
        );
      }
    }
    return passingCompanionCondition(
      kind === "keruga"
        ? "Every starting-deck card is a land or has mana value 3 or greater."
        : kind === "lurrus"
          ? "Every permanent card in the starting deck has mana value 2 or less."
          : "Every starting-deck card is a land or has an odd mana value.",
    );
  }

  if (kind === "lutri") {
    const names = collectCompanionInputs(
      cards,
      (facts) => facts.interchangeableNames,
      "official name-equivalence metadata",
    );
    if (names.state !== "known") return names;
    const nonlands = cards.flatMap((card, index) =>
      isLandCard(typeLines.values[index]!.value) ? [] : [{ card, names: names.values[index]!.value }],
    );
    const repeatedQuantity = nonlands.find((item) => item.card.entry.quantity > 1);
    if (repeatedQuantity) {
      return failingCompanionCondition(
        `${repeatedQuantity.card.facts.englishName} appears more than once as a nonland card, even if another copy permission allows it.`,
      );
    }
    for (let left = 0; left < nonlands.length; left += 1) {
      for (let right = left + 1; right < nonlands.length; right += 1) {
        if (nonlands[left]!.names.some((name) => nonlands[right]!.names.includes(name))) {
          return failingCompanionCondition(
            `${nonlands[left]!.card.facts.englishName} shares an official deck-construction name with another nonland card.`,
          );
        }
      }
    }
    return passingCompanionCondition(
      "Every nonland card in the starting deck has a different official deck-construction name.",
    );
  }

  if (kind === "umori") {
    const nonlandTypes = typeLines.values.map((item) => cardTypes(item.value)).filter((types) => !types.has("Land"));
    const shared =
      nonlandTypes.length === 0
        ? new Set<string>()
        : nonlandTypes
            .slice(1)
            .reduce(
              (intersection, types) => new Set([...intersection].filter((type) => types.has(type))),
              new Set(nonlandTypes[0]),
            );
    return shared.size > 0
      ? passingCompanionCondition(`Every nonland card shares the card type ${[...shared][0]}.`)
      : failingCompanionCondition("The nonland cards in the starting deck do not share one card type.");
  }

  const oracleTexts = collectCompanionInputs(
    cards,
    (facts) => facts.companionPredicateInputs.oracleTexts,
    "Oracle text",
  );
  if (oracleTexts.state !== "known") return oracleTexts;
  const invalid = cards.find(
    (_, index) =>
      isPermanentCard(typeLines.values[index]!.value) &&
      !hasActivatedAbility(typeLines.values[index]!.value, oracleTexts.values[index]!.value),
  );
  return invalid
    ? failingCompanionCondition(
        `${invalid.facts.englishName} is a permanent card without a source-backed activated ability.`,
      )
    : passingCompanionCondition("Every permanent card in the starting deck has an activated ability.");
}

/** The card's own copy permission, or the profile's limit when the card has none. */
function copyLimitFor(profile: CommanderRulesProfile, facts: CommanderCardFacts): CommanderRulesProfile["copyLimit"] {
  if (facts.copyLimit.state !== "known") return facts.copyLimit;
  return facts.copyLimit.value.kind === "default"
    ? profile.copyLimit
    : { state: "known", value: facts.copyLimit.value.maximum };
}

function evaluateNameEquivalence(
  profile: CommanderRulesProfile,
  entries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  findings: CommanderLegalityFinding[],
): void {
  const knownEntries: Array<{
    entry: DeckEntry;
    facts: CommanderCardFacts;
    names: string[];
    isBasicLand: boolean;
    copyLimit: number | null;
  }> = [];
  let unavailable: CommanderLegalityFinding | undefined;

  for (const entry of entries) {
    const oracleId = knownIdentity(entry);
    if (!oracleId) {
      unavailable ??= finding(profile, "unknown", "card-facts-unknown", "card", {
        detail: "An unresolved deck identity cannot be checked for official name equivalence.",
      });
      continue;
    }
    const facts = factsByOracleId.get(oracleId);
    if (!addFactAvailabilityFinding(profile, facts, oracleId, findings)) {
      unavailable ??= findings.at(-1);
      continue;
    }
    if (facts.interchangeableNames.state !== "known") {
      const result = unsupportedOrUnknown(
        profile,
        facts.interchangeableNames,
        "card",
        {
          unknown: "name-equivalence-unknown",
          unsupported: "name-equivalence-unsupported",
        },
        oracleId,
      );
      unavailable ??= result;
      continue;
    }
    if (facts.isBasicLand.state !== "known") {
      const result = unsupportedOrUnknown(
        profile,
        facts.isBasicLand,
        "card",
        {
          unknown: "name-equivalence-unknown",
          unsupported: "name-equivalence-unsupported",
        },
        oracleId,
      );
      unavailable ??= result;
      continue;
    }
    const copyLimit = copyLimitFor(profile, facts);
    if (copyLimit.state !== "known") {
      const result = unsupportedOrUnknown(
        profile,
        copyLimit,
        "card",
        {
          unknown: "copy-permission-unknown",
          unsupported: "copy-permission-unsupported",
        },
        oracleId,
      );
      unavailable ??= result;
      continue;
    }
    knownEntries.push({
      entry,
      facts,
      names: facts.interchangeableNames.value,
      isBasicLand: facts.isBasicLand.value,
      copyLimit: copyLimit.value,
    });
  }

  // Copies of one card beyond its known limit are illegal whatever the interchangeable-name
  // metadata says: unknown equivalences could only add collisions, never remove this one.
  const copiesByCard = new Map<string, { name: string; limit: number; quantity: number }>();
  for (const entry of entries) {
    const oracleId = knownIdentity(entry);
    const facts = oracleId ? factsByOracleId.get(oracleId) : undefined;
    if (!oracleId || !facts || facts.isBasicLand.state !== "known" || facts.isBasicLand.value) continue;
    const copyLimit = copyLimitFor(profile, facts);
    if (copyLimit.state !== "known" || copyLimit.value === null) continue;
    const current = copiesByCard.get(oracleId);
    copiesByCard.set(oracleId, {
      name: facts.englishName,
      limit: copyLimit.value,
      quantity: (current?.quantity ?? 0) + entry.quantity,
    });
  }
  const excess = [...copiesByCard.values()].find((card) => card.quantity > card.limit);
  if (excess) {
    findings.push(
      finding(profile, "illegal", "name-equivalence", "deck", { detail: `Duplicate non-basic name: ${excess.name}` }),
    );
    return;
  }

  if (unavailable) {
    findings.push(unavailable);
    return;
  }

  const nonBasicEntries = knownEntries.filter((item) => !item.isBasicLand);
  const parents = nonBasicEntries.map((_, index) => index);
  const root = (index: number): number => {
    let current = index;
    while (parents[current] !== current) current = parents[current]!;
    return current;
  };
  for (let leftIndex = 0; leftIndex < nonBasicEntries.length; leftIndex += 1) {
    const left = nonBasicEntries[leftIndex]!;
    for (let rightIndex = leftIndex + 1; rightIndex < nonBasicEntries.length; rightIndex += 1) {
      const right = nonBasicEntries[rightIndex]!;
      if (left.names.some((name) => right.names.includes(name))) {
        parents[root(rightIndex)] = root(leftIndex);
      }
    }
  }
  const groups = new Map<number, typeof nonBasicEntries>();
  for (let index = 0; index < nonBasicEntries.length; index += 1) {
    const groupRoot = root(index);
    groups.set(groupRoot, [...(groups.get(groupRoot) ?? []), nonBasicEntries[index]!]);
  }
  const collisions = [...groups.values()].flatMap((group) => {
    const limit = group.some((item) => item.copyLimit === null)
      ? null
      : Math.max(...group.map((item) => item.copyLimit ?? 0));
    const quantity = group.reduce((total, item) => total + item.entry.quantity, 0);
    return limit !== null && quantity > limit ? [group[0]!.facts.englishName] : [];
  });
  findings.push(
    finding(profile, collisions.length > 0 ? "illegal" : "legal", "name-equivalence", "deck", {
      detail:
        collisions.length > 0
          ? `Duplicate non-basic name: ${collisions[0]}`
          : "All playable names are distinct under official interchangeable-name metadata.",
    }),
  );
}

/** Per-card format legality from the installed card data, by Oracle ID. */
export type CardLegalities = { dataDate?: string; values: ReadonlyMap<string, string> };

/** Counts copies by English card name. One card printed under two names shares an Oracle ID and so counts once. */
function evaluateCopies(
  profile: CommanderRulesProfile,
  entries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  findings: CommanderLegalityFinding[],
): void {
  const before = findings.length;
  const copies = new Map<string, { oracleId: string; limit: number; quantity: number }>();
  for (const entry of entries) {
    const oracleId = knownIdentity(entry);
    const facts = oracleId ? factsByOracleId.get(oracleId) : undefined;
    if (!oracleId || !facts) {
      findings.push(
        finding(profile, "unknown", "card-facts-unknown", "card", {
          oracleId,
          detail: `${entry.name} could not be checked: the installed card data has no facts for it.`,
        }),
      );
      continue;
    }
    if (facts.isBasicLand.state === "known" && facts.isBasicLand.value) continue;
    const limit = facts.isBasicLand.state === "known" ? copyLimitFor(profile, facts) : facts.isBasicLand;
    if (limit.state !== "known") {
      findings.push(
        finding(profile, limit.state, `copy-permission-${limit.state}`, "card", {
          oracleId,
          detail: `How many copies of ${facts.englishName} are allowed is not known.`,
        }),
      );
      continue;
    }
    if (limit.value === null) continue;
    const quantity = (copies.get(facts.englishName)?.quantity ?? 0) + entry.quantity;
    copies.set(facts.englishName, { oracleId, limit: limit.value, quantity });
  }
  for (const [name, { oracleId, limit, quantity }] of copies) {
    if (quantity <= limit) continue;
    findings.push(
      finding(profile, "illegal", "copy-limit", "card", {
        oracleId,
        detail: `${quantity} copies of ${name}; at most ${limit} are allowed.`,
      }),
    );
  }
  if (findings.length === before) findings.push(finding(profile, "legal", "copy-limit", "deck"));
}

function evaluateCardLegalities(
  profile: CommanderRulesProfile,
  formatLabel: string,
  entries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  values: CardLegalities["values"],
  findings: CommanderLegalityFinding[],
): void {
  if (values.size === 0) {
    findings.push(
      finding(profile, "unknown", "card-legality-unknown", "deck", {
        detail: `The installed card data does not say which cards are legal in ${formatLabel}.`,
      }),
    );
    return;
  }
  const names = new Map<string, string>();
  for (const entry of entries) {
    const oracleId = knownIdentity(entry);
    if (oracleId) names.set(oracleId, factsByOracleId.get(oracleId)?.englishName ?? entry.name);
  }
  for (const [oracleId, name] of names) {
    const value = values.get(oracleId);
    findings.push(
      value === "legal"
        ? finding(profile, "legal", "banned-card", "card", { oracleId })
        : value === "banned"
          ? finding(profile, "illegal", "banned-card", "card", {
              oracleId,
              detail: `${name} is banned in ${formatLabel}.`,
            })
          : value === "not_legal"
            ? finding(profile, "illegal", "not-legal-in-format", "card", {
                oracleId,
                detail: `${name} is not legal in ${formatLabel}.`,
              })
            : finding(profile, "unknown", "card-legality-unknown", "card", {
                oracleId,
                detail: `The installed card data does not say whether ${name} is legal in ${formatLabel}.`,
              }),
    );
  }
}

function evaluatePreGameChoices(
  profile: CommanderRulesProfile,
  entries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  findings: CommanderLegalityFinding[],
): void {
  for (const entry of entries) {
    const oracleId = knownIdentity(entry);
    if (!oracleId) continue;
    const facts = factsByOracleId.get(oracleId);
    if (!facts) continue;
    if (facts.preGameChoice.state !== "known") {
      findings.push(
        unsupportedOrUnknown(
          profile,
          facts.preGameChoice,
          "card",
          {
            unknown: "pre-game-choice-unknown",
            unsupported: "pre-game-choice-unsupported",
          },
          oracleId,
        ),
      );
    } else if (facts.preGameChoice.value === "required") {
      findings.push(
        finding(profile, "unknown", "pre-game-choice-unknown", "card", {
          oracleId,
          detail: "This card requires a pre-game choice that the deck version does not record.",
        }),
      );
    }
  }
}

export type ValidCommanderPairing =
  | "partner"
  | "partner-keyed"
  | "friends-forever"
  | "partner-with"
  | "choose-a-background"
  | "doctors-companion";

type CommanderPairingEvaluation =
  | { state: "not-applicable" }
  | { state: "legal"; kind: ValidCommanderPairing }
  | { state: "illegal" | "unknown" | "unsupported" };

function hasPairingMarker(facts: CommanderCardFacts, predicate: (marker: CommanderPairingMarker) => boolean): boolean {
  return facts.pairing.state === "known" && facts.pairing.value.some(predicate);
}

/** The official pairing two known Commander facts form, or undefined when they form none. */
export function commanderPairingKind(
  left: CommanderCardFacts,
  right: CommanderCardFacts,
): ValidCommanderPairing | undefined {
  const mutualPartner =
    hasPairingMarker(left, (marker) => marker.kind === "partner") &&
    hasPairingMarker(right, (marker) => marker.kind === "partner");
  const keyedPartner =
    left.pairing.state === "known" &&
    left.pairing.value.some(
      (marker) =>
        marker.kind === "partner-keyed" &&
        hasPairingMarker(right, (other) => other.kind === "partner-keyed" && other.key === marker.key),
    );
  const friendsForever =
    hasPairingMarker(left, (marker) => marker.kind === "friends-forever") &&
    hasPairingMarker(right, (marker) => marker.kind === "friends-forever");
  const exactPartnerWith =
    hasPairingMarker(
      left,
      (marker) => marker.kind === "partner-with" && marker.targetEnglishName === right.englishName,
    ) &&
    hasPairingMarker(
      right,
      (marker) => marker.kind === "partner-with" && marker.targetEnglishName === left.englishName,
    );
  const chooseBackground =
    (hasPairingMarker(left, (marker) => marker.kind === "choose-a-background") &&
      hasPairingMarker(right, (marker) => marker.kind === "background")) ||
    (hasPairingMarker(right, (marker) => marker.kind === "choose-a-background") &&
      hasPairingMarker(left, (marker) => marker.kind === "background"));
  const doctorsCompanion =
    (hasPairingMarker(left, (marker) => marker.kind === "doctors-companion") &&
      hasPairingMarker(right, (marker) => marker.kind === "doctor")) ||
    (hasPairingMarker(right, (marker) => marker.kind === "doctors-companion") &&
      hasPairingMarker(left, (marker) => marker.kind === "doctor"));

  return mutualPartner
    ? "partner"
    : keyedPartner
      ? "partner-keyed"
      : friendsForever
        ? "friends-forever"
        : exactPartnerWith
          ? "partner-with"
          : chooseBackground
            ? "choose-a-background"
            : doctorsCompanion
              ? "doctors-companion"
              : undefined;
}

function evaluateTwoCommanderPairing(
  profile: CommanderRulesProfile,
  commanderEntries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  findings: CommanderLegalityFinding[],
): CommanderPairingEvaluation {
  if (commanderEntries.length !== 2) return { state: "not-applicable" };

  const identities = commanderEntries.map(knownIdentity);
  const leftId = identities[0];
  const rightId = identities[1];
  if (!leftId || !rightId) {
    findings.push(
      finding(profile, "unknown", "commander-pairing-unknown", "commander", {
        detail: "Both Commander identities must be resolved before their pairing can be checked.",
      }),
    );
    return { state: "unknown" };
  }
  if (leftId === rightId) {
    findings.push(
      finding(profile, "illegal", "commander-pairing", "commander", {
        oracleId: leftId,
        detail: "A two-Commander pair must contain two distinct Oracle identities.",
      }),
    );
    return { state: "illegal" };
  }

  const left = factsByOracleId.get(leftId);
  const right = factsByOracleId.get(rightId);
  if (!left || !right) {
    findings.push(
      finding(profile, "unknown", "commander-pairing-unknown", "commander", {
        oracleId: !left ? leftId : rightId,
        detail: "Source-backed pairing facts are missing for a Commander identity.",
      }),
    );
    return { state: "unknown" };
  }

  const unavailable = [left, right].find((facts) => facts.pairing.state !== "known");
  if (unavailable && unavailable.pairing.state !== "known") {
    findings.push(
      unsupportedOrUnknown(
        profile,
        unavailable.pairing,
        "commander",
        {
          unknown: "commander-pairing-unknown",
          unsupported: "commander-pairing-unsupported",
        },
        unavailable.oracleId,
      ),
    );
    return { state: unavailable.pairing.state };
  }

  const kind = commanderPairingKind(left, right);
  findings.push(
    finding(profile, kind ? "legal" : "illegal", "commander-pairing", "commander", {
      detail: kind
        ? `The two Commander identities form a valid ${kind} pair.`
        : "The two Commander identities do not share one supported official pairing variant.",
    }),
  );
  return kind ? { state: "legal", kind } : { state: "illegal" };
}

function evaluateCompanion(
  profile: CommanderRulesProfile,
  companionEntries: DeckEntry[],
  startingDeckEntries: DeckEntry[],
  /** Commanders whose colour identity binds the Companion; undefined when the format or pairing sets none. */
  colorCommanders: DeckEntry[] | undefined,
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  findings: CommanderLegalityFinding[],
  /** Off when per-card legalities and the sideboard copy limit already decide bans and shared names. */
  checkBanAndName: boolean,
): void {
  findings.push(
    finding(profile, companionEntries.length <= 1 ? "legal" : "illegal", "companion-count", "deck", {
      detail:
        companionEntries.length === 0
          ? "No Companion is selected."
          : `Found ${companionEntries.length} Companion entr${companionEntries.length === 1 ? "y" : "ies"}; at most one is allowed.`,
    }),
  );
  if (companionEntries.length !== 1) return;

  const companionEntry = companionEntries[0]!;
  const quantityValid = companionEntry.quantity === 1;
  findings.push(
    finding(
      profile,
      quantityValid ? "legal" : "illegal",
      "companion-quantity",
      "card",
      quantityValid ? {} : { detail: "A Companion entry must have quantity 1." },
    ),
  );

  const companionId = knownIdentity(companionEntry);
  if (!companionId) {
    findings.push(
      finding(profile, "unknown", "companion-identity-unknown", "card", {
        detail: "The Companion identity is unresolved.",
      }),
    );
    return;
  }
  const companionFacts = factsByOracleId.get(companionId);
  if (!companionFacts) {
    findings.push(
      finding(profile, "unknown", "companion-identity-unknown", "card", {
        oracleId: companionId,
        detail: "No source-backed facts were supplied for the Companion identity.",
      }),
    );
    return;
  }

  if (!checkBanAndName) {
    // The card pool and copy checks cover the companion as a sideboard card.
  } else if (profile.companionBannedOracleIds.state !== "known") {
    findings.push(
      unsupportedOrUnknown(
        profile,
        profile.companionBannedOracleIds,
        "card",
        {
          unknown: "companion-profile-restriction-unknown",
          unsupported: "companion-profile-restriction-unsupported",
        },
        companionId,
      ),
    );
  } else if (profile.companionBannedOracleIds.value.includes(companionId)) {
    findings.push(
      finding(profile, "illegal", "companion-profile-restriction", "card", {
        oracleId: companionId,
        detail: `${companionFacts.englishName} is prohibited specifically as a Companion by the pinned profile.`,
      }),
    );
  }

  const startingDeck = resolveStartingDeckCards(startingDeckEntries, factsByOracleId);
  if (startingDeck.state !== "known") {
    findings.push(
      finding(profile, startingDeck.state, `companion-condition-${startingDeck.state}`, "deck", {
        oracleId: companionId,
        detail: startingDeck.detail,
      }),
    );
    return;
  }

  const companionNames = companionFacts.interchangeableNames;
  if (!checkBanAndName) {
    // As above.
  } else if (companionNames.state !== "known") {
    findings.push(
      unsupportedOrUnknown(
        profile,
        companionNames,
        "card",
        {
          unknown: "companion-name-conflict-unknown",
          unsupported: "companion-name-conflict-unsupported",
        },
        companionId,
      ),
    );
  } else {
    const startingNames = collectCompanionInputs(
      startingDeck.cards,
      (facts) => facts.interchangeableNames,
      "official name-equivalence metadata",
    );
    if (startingNames.state !== "known") {
      findings.push(
        finding(profile, startingNames.state, `companion-name-conflict-${startingNames.state}`, "deck", {
          oracleId: companionId,
          detail: startingNames.detail,
        }),
      );
    } else {
      const conflict = startingNames.values.find((item) =>
        item.value.some((name) => companionNames.value.includes(name)),
      );
      findings.push(
        finding(profile, conflict ? "illegal" : "legal", "companion-name-conflict", "card", {
          oracleId: companionId,
          detail: conflict
            ? `${companionFacts.englishName} shares an official deck-construction name with ${conflict.card.facts.englishName} in the starting deck.`
            : "The Companion does not share an official deck-construction name with a starting-deck card.",
        }),
      );
    }
  }

  if (colorCommanders) {
    if (companionFacts.colorIdentity.state !== "known") {
      findings.push(
        unsupportedOrUnknown(
          profile,
          companionFacts.colorIdentity,
          "card",
          {
            unknown: "companion-color-identity-unknown",
            unsupported: "companion-color-identity-unsupported",
          },
          companionId,
        ),
      );
    } else {
      const commanderColors = new Set<"W" | "U" | "B" | "R" | "G">();
      let unavailable: { state: "unknown" | "unsupported"; oracleId?: string; detail?: string } | undefined;
      for (const entry of colorCommanders) {
        const oracleId = knownIdentity(entry);
        const facts = oracleId ? factsByOracleId.get(oracleId) : undefined;
        if (!oracleId || !facts) {
          unavailable = {
            state: "unknown",
            oracleId,
            detail: "Commander color identity is unavailable for the Companion color check.",
          };
          break;
        }
        if (facts.colorIdentity.state !== "known") {
          unavailable = { state: facts.colorIdentity.state, oracleId, detail: facts.colorIdentity.detail };
          break;
        }
        for (const color of facts.colorIdentity.value) commanderColors.add(color);
      }
      if (unavailable) {
        findings.push(
          finding(profile, unavailable.state, `companion-color-identity-${unavailable.state}`, "card", {
            oracleId: companionId,
            detail: unavailable.detail ?? "Commander color identity is unavailable for the Companion color check.",
          }),
        );
      } else {
        const offColor = companionFacts.colorIdentity.value.filter((color) => !commanderColors.has(color));
        findings.push(
          finding(profile, offColor.length > 0 ? "illegal" : "legal", "companion-color-identity", "card", {
            oracleId: companionId,
            detail:
              offColor.length > 0
                ? `Companion color identity ${offColor.join(", ")} is outside the commander's identity.`
                : "The Companion color identity is within the commander's identity.",
          }),
        );
      }
    }
  }

  const condition = companionFacts.companionPredicateInputs.companionCondition;
  if (condition.state !== "known") {
    findings.push(
      unsupportedOrUnknown(
        profile,
        condition,
        "card",
        {
          unknown: "companion-condition-unknown",
          unsupported: "companion-condition-unsupported",
        },
        companionId,
      ),
    );
    return;
  }
  if (condition.value === null) {
    findings.push(
      finding(profile, "illegal", "companion-identity", "card", {
        oracleId: companionId,
        detail: `${companionFacts.englishName} has no source-backed Companion ability.`,
      }),
    );
    return;
  }
  const supported = ordinaryCompanions[companionFacts.englishName];
  if (!supported) {
    findings.push(
      finding(profile, "unsupported", "companion-condition-unsupported", "card", {
        oracleId: companionId,
        detail: `${companionFacts.englishName} has a Companion condition outside the pinned evaluator's supported identities.`,
      }),
    );
    return;
  }
  if (condition.value !== supported.condition) {
    findings.push(
      finding(profile, "unsupported", "companion-condition-unsupported", "card", {
        oracleId: companionId,
        detail: `${companionFacts.englishName} has source text that does not match the condition supported by this pinned profile.`,
      }),
    );
    return;
  }

  const result = evaluateOrdinaryCompanionCondition(profile, supported.kind, startingDeck.cards);
  findings.push(
    finding(
      profile,
      result.state,
      result.state === "unknown" || result.state === "unsupported"
        ? `companion-condition-${result.state}`
        : "companion-condition",
      "deck",
      { oracleId: companionId, detail: result.detail },
    ),
  );
}

function evaluateCommanderEligibility(
  profile: CommanderRulesProfile,
  commanderEntries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  pairing: CommanderPairingEvaluation,
  findings: CommanderLegalityFinding[],
): void {
  for (const entry of commanderEntries) {
    const oracleId = knownIdentity(entry);
    if (!oracleId) {
      findings.push(
        finding(profile, "unknown", "card-facts-unknown", "commander", {
          detail: "An unresolved Commander identity cannot be checked for eligibility.",
        }),
      );
      continue;
    }
    const facts = factsByOracleId.get(oracleId);
    if (!addFactAvailabilityFinding(profile, facts, oracleId, findings)) continue;

    const pairedBackground =
      pairing.state === "legal" &&
      pairing.kind === "choose-a-background" &&
      hasPairingMarker(facts, (marker) => marker.kind === "background");
    findings.push(
      pairedBackground
        ? finding(profile, "legal", "commander-eligibility", "commander", {
            oracleId,
            detail: "A source-backed Background is eligible as the second Commander for Choose a Background.",
          })
        : facts.commanderEligibility.state === "known"
          ? finding(
              profile,
              facts.commanderEligibility.value ? "legal" : "illegal",
              "commander-eligibility",
              "commander",
              {
                oracleId,
                detail: facts.commanderEligibility.value
                  ? undefined
                  : "Source-backed facts do not permit this card to be a Commander.",
              },
            )
          : unsupportedOrUnknown(
              profile,
              facts.commanderEligibility,
              "commander",
              {
                unknown: "commander-eligibility",
                unsupported: "commander-eligibility",
              },
              oracleId,
            ),
    );
  }
}

function evaluateColors(
  profile: CommanderRulesProfile,
  commanderEntries: DeckEntry[],
  mainboardEntries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  findings: CommanderLegalityFinding[],
): void {
  const commanderColors = new Set<"W" | "U" | "B" | "R" | "G">();
  let commanderColorsAvailable = true;
  for (const entry of commanderEntries) {
    const oracleId = knownIdentity(entry);
    if (!oracleId) {
      commanderColorsAvailable = false;
      findings.push(
        finding(profile, "unknown", "color-identity-unknown", "commander", {
          detail: "An unresolved commander identity has no source-backed color identity.",
        }),
      );
      continue;
    }
    const facts = factsByOracleId.get(oracleId);
    if (!addFactAvailabilityFinding(profile, facts, oracleId, findings)) {
      commanderColorsAvailable = false;
      continue;
    }
    if (facts.colorIdentity.state !== "known") {
      commanderColorsAvailable = false;
      findings.push(
        unsupportedOrUnknown(
          profile,
          facts.colorIdentity,
          "commander",
          {
            unknown: "color-identity-unknown",
            unsupported: "color-identity-unsupported",
          },
          oracleId,
        ),
      );
      continue;
    }
    for (const color of facts.colorIdentity.value) commanderColors.add(color);
  }

  if (!commanderColorsAvailable) return;

  for (const entry of mainboardEntries) {
    const oracleId = knownIdentity(entry);
    if (!oracleId) continue;
    const facts = factsByOracleId.get(oracleId);
    if (!facts) continue;
    if (facts.colorIdentity.state !== "known") {
      findings.push(
        unsupportedOrUnknown(
          profile,
          facts.colorIdentity,
          "card",
          {
            unknown: "color-identity-unknown",
            unsupported: "color-identity-unsupported",
          },
          oracleId,
        ),
      );
      continue;
    }
    const offColor = facts.colorIdentity.value.filter((color) => !commanderColors.has(color));
    if (offColor.length > 0) {
      findings.push(
        finding(profile, "illegal", "color-identity", "card", {
          oracleId,
          detail: `Color identity ${offColor.join(", ")} is outside the commander's identity.`,
        }),
      );
      continue;
    }

    if (facts.basicLandTypes.state !== "known") {
      findings.push(
        unsupportedOrUnknown(
          profile,
          facts.basicLandTypes,
          "card",
          {
            unknown: "basic-land-mana-unknown",
            unsupported: "basic-land-mana-unsupported",
          },
          oracleId,
        ),
      );
      continue;
    }
    const generatedColors = facts.basicLandTypes.value
      .map((type) => basicLandColor[type])
      .filter((color): color is "W" | "U" | "B" | "R" | "G" => color !== null);
    const invalidBasicLandColors = generatedColors.filter((color) => !commanderColors.has(color));
    findings.push(
      finding(
        profile,
        invalidBasicLandColors.length > 0 ? "illegal" : "legal",
        invalidBasicLandColors.length > 0 ? "basic-land-mana" : "color-identity",
        "card",
        {
          oracleId,
          detail:
            invalidBasicLandColors.length > 0
              ? `Basic land types can produce ${invalidBasicLandColors.join(", ")} outside the commander's identity.`
              : undefined,
        },
      ),
    );
  }
}

function evaluateBannedCards(
  profile: CommanderRulesProfile,
  entries: DeckEntry[],
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
  findings: CommanderLegalityFinding[],
): void {
  if (profile.bannedOracleIds.state !== "known") {
    findings.push(
      unsupportedOrUnknown(
        profile,
        profile.bannedOracleIds,
        "deck",
        {
          unknown: "banned-list-unknown",
          unsupported: "banned-list-unsupported",
        },
        undefined,
      ),
    );
    return;
  }
  const banned = new Set(profile.bannedOracleIds.value);
  for (const entry of entries) {
    const oracleId = knownIdentity(entry);
    if (!oracleId) continue;
    if (!addFactAvailabilityFinding(profile, factsByOracleId.get(oracleId), oracleId, findings)) continue;
    findings.push(
      finding(profile, banned.has(oracleId) ? "illegal" : "legal", "banned-card", "card", {
        oracleId,
        detail: banned.has(oracleId)
          ? "Oracle identity appears in the pinned Commander banned-list snapshot."
          : undefined,
      }),
    );
  }
}

function evaluateDeckSize(
  profile: CommanderRulesProfile,
  quantity: number,
  findings: CommanderLegalityFinding[],
): void {
  if (profile.deckSize.state !== "known") {
    findings.push(
      unsupportedOrUnknown(profile, profile.deckSize, "deck", { unknown: "deck-size", unsupported: "deck-size" }),
    );
    return;
  }
  const size = profile.deckSize.value;
  const [min, max] = "exact" in size ? [size.exact, size.exact] : [size.min, size.max];
  const valid = quantity >= min && (max === null || quantity <= max);
  const boards = profile.commander ? "Commander and Mainboard contain" : "The mainboard contains";
  const expected = min === max ? `${min}` : max === null ? `at least ${min}` : `${min} to ${max}`;
  findings.push(
    finding(profile, valid ? "legal" : "illegal", "deck-size", "deck", {
      detail: !valid
        ? `${boards} ${quantity} cards; expected ${expected}.`
        : `${boards} ${min === max ? "exactly " : ""}${quantity} cards.`,
    }),
  );
}

/**
 * Evaluate the first bounded P2-02 slice against a caller-supplied immutable
 * profile and source-backed card facts. No network or database access occurs.
 *
 * Ordinary Companion conditions use only the pinned profile and source-backed
 * catalog facts supplied by the caller.
 *
 * `cardLegalities` is how a constructed format decides its card pool and bans; copies then count by card name,
 * and a companion counts as the sideboard card it is. Without it the profile's own banned list decides.
 */
export function evaluateCommanderLegality(
  profileInput: CommanderRulesProfile,
  versionInput: DeckVersion,
  factsInput: ReadonlyMap<string, CommanderCardFacts>,
  catalogSnapshotIdInput: string,
  factsSnapshotIdInput?: string,
  cardLegalities?: CardLegalities,
): CommanderLegalityResult {
  const profile = commanderRulesProfileSchema.parse(profileInput);
  const version = deckVersionSchema.parse(versionInput);
  const catalogSnapshotId = snapshotIdSchema.parse(catalogSnapshotIdInput);
  const factsSnapshotId = factsSnapshotIdInput === undefined ? undefined : snapshotIdSchema.parse(factsSnapshotIdInput);
  const factsByOracleId = new Map<string, CommanderCardFacts>();
  for (const [oracleId, rawFacts] of factsInput) {
    const facts = commanderCardFactsSchema.parse(rawFacts);
    if (facts.oracleId !== oracleId) throw new Error(`Commander facts key does not match ${facts.oracleId}`);
    factsByOracleId.set(oracleId, facts);
  }

  const findings: CommanderLegalityFinding[] = [];
  const mismatchedFacts = [...factsByOracleId.values()].filter(
    (facts) => facts.sourceSnapshotId !== (factsSnapshotId ?? catalogSnapshotId),
  );
  if (mismatchedFacts.length > 0) {
    findings.push(
      finding(profile, "unknown", "catalog-snapshot-mismatch", "deck", {
        detail: cardLegalities
          ? "Card facts must all come from the card data identified by the result."
          : "Commander facts must all come from the catalog snapshot identified by the result.",
      }),
    );
  }
  if (version.format !== profile.format) {
    findings.push(
      finding(profile, "illegal", "format-mismatch", "deck", {
        detail: `Expected ${profile.format}; received ${version.format}.`,
      }),
    );
  } else {
    findings.push(finding(profile, "legal", "format-mismatch", "deck"));
  }

  const commanderEntries = version.entries.filter((entry) => entry.board === "commander");
  const mainboardEntries = version.entries.filter((entry) => entry.board === "mainboard");
  const playable = playableEntries(version);

  let pairing: CommanderPairingEvaluation = { state: "not-applicable" };
  const commanderRule = profile.commander;
  if (commanderRule && commanderRule.state !== "known") {
    findings.push(
      unsupportedOrUnknown(profile, commanderRule, "deck", {
        unknown: "commander-count",
        unsupported: "commander-count",
      }),
    );
  } else if (commanderRule) {
    const { required, min, max } = commanderRule.value;
    const commanderCount = commanderEntries.length;
    const commanderCountValid = commanderCount === 0 ? !required : commanderCount >= min && commanderCount <= max;
    const commanderQuantityValid = commanderEntries.every((entry) => entry.quantity === 1);
    findings.push(
      finding(profile, commanderCountValid ? "legal" : "illegal", "commander-count", "deck", {
        detail: `Found ${commanderCount} Commander entr${commanderCount === 1 ? "y" : "ies"}.`,
      }),
    );
    findings.push(
      finding(
        profile,
        commanderQuantityValid ? "legal" : "illegal",
        "commander-quantity",
        "commander",
        commanderQuantityValid ? undefined : { detail: "Each Commander entry must have quantity 1." },
      ),
    );
    pairing = evaluateTwoCommanderPairing(profile, commanderEntries, factsByOracleId, findings);
    evaluateCommanderEligibility(profile, commanderEntries, factsByOracleId, pairing, findings);
  }

  evaluateDeckSize(profile, sumQuantity(playable), findings);

  const companionEntries = version.entries.filter((entry) => entry.board === "companion");
  const sideboardEntries = version.entries.filter(
    (entry) => entry.board === "sideboard" || (cardLegalities && entry.board === "companion"),
  );
  if (profile.sideboard.state !== "known") {
    findings.push(
      unsupportedOrUnknown(profile, profile.sideboard, "deck", {
        unknown: "sideboard-size",
        unsupported: "sideboard-size",
      }),
    );
  } else if (profile.sideboard.value.kind === "allowed") {
    const quantity = sumQuantity(sideboardEntries);
    const { maximum } = profile.sideboard.value;
    findings.push(
      finding(profile, quantity <= maximum ? "legal" : "illegal", "sideboard-size", "deck", {
        detail: `The sideboard contains ${quantity} cards; at most ${maximum} are allowed.`,
      }),
    );
  }
  // An allowed sideboard shares the deck's copy limit and banned list.
  const checked =
    profile.sideboard.state === "known" && profile.sideboard.value.kind === "allowed"
      ? [...playable, ...sideboardEntries]
      : playable;

  const colorScoped =
    commanderRule?.state === "known" &&
    commanderRule.value.colorIdentity &&
    (commanderEntries.length === 1 || pairing.state === "legal");
  if (!cardLegalities || companionEntries.length > 0) {
    evaluateCompanion(
      profile,
      companionEntries,
      playable,
      colorScoped ? commanderEntries : undefined,
      factsByOracleId,
      findings,
      cardLegalities === undefined,
    );
  }

  if (cardLegalities) {
    evaluateCopies(profile, checked, factsByOracleId, findings);
    evaluateCardLegalities(
      profile,
      deckFormatLabels[version.format],
      checked,
      factsByOracleId,
      cardLegalities.values,
      findings,
    );
  } else {
    evaluateNameEquivalence(profile, checked, factsByOracleId, findings);
    evaluateBannedCards(profile, [...checked, ...companionEntries], factsByOracleId, findings);
  }
  if (colorScoped) evaluateColors(profile, commanderEntries, mainboardEntries, factsByOracleId, findings);
  evaluatePreGameChoices(profile, playable, factsByOracleId, findings);

  return commanderLegalityResultSchema.parse({
    schemaVersion: 1,
    state: summarize(findings),
    profileId: profile.profileId,
    effectiveDate: profile.effectiveDate,
    catalogSnapshotId,
    ...(factsSnapshotId ? { factsSnapshotId } : {}),
    ...(profile.sources.some((source) => source.kind === "scryfall-oracle-cards") ? { scryfallDataDate: true } : {}),
    ...(cardLegalities?.dataDate ? { cardDataDate: cardLegalities.dataDate.slice(0, 10) } : {}),
    deckSize: profile.deckSize,
    findings,
  });
}
