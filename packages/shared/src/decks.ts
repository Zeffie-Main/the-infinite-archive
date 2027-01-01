import { z } from "zod";
import type { storedDeckValidationResponseSchema } from "./wire.js";
import { finishSchema, moneySchema } from "./money.js";
import { socialPolicySchema } from "./social-policy.js";
import {
  deckEntryIdSchema,
  deckIdSchema,
  deckVersionIdSchema,
  knowledgeSchema,
  nonEmptyTextSchema,
  oracleIdSchema,
  printingIdSchema,
  timestampSchema,
  unknownReasonSchema,
  unresolvedDeckIdentityIdSchema,
} from "./values.js";

export const DECK_TITLE_MAX_LENGTH = 500;

export const deckBoardSchema = z.enum([
  "commander",
  "mainboard",
  "sideboard",
  "companion",
  "considering",
  "maybeboard",
]);

export const deckFormatSchema = z.enum(["commander-paper-multiplayer", "modern-paper", "no-format"]);
export type DeckFormat = z.infer<typeof deckFormatSchema>;
export const deckFormatLabels: Record<DeckFormat, string> = {
  "commander-paper-multiplayer": "Commander",
  "modern-paper": "Modern",
  "no-format": "No format",
};

const drawProbabilitySchema = z.number().min(0).max(1);
export const deckDrawConsistencySchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unknown") }),
  z.object({
    state: z.literal("known"),
    assumptions: z.array(nonEmptyTextSchema).min(1),
    keepableOpener: drawProbabilitySchema.optional(),
    threeLandsByTurnThree: drawProbabilitySchema.optional(),
    rampByTurnThree: drawProbabilitySchema.optional(),
    twoRampByTurnThree: drawProbabilitySchema.optional(),
    commanderOnCurve: drawProbabilitySchema.optional(),
    averageLandsInOpener: z.number().min(0).max(7).optional(),
    pins: z.object({
      kit: z.object({ libSha256: nonEmptyTextSchema }),
      cardData: z.object({ sha256: nonEmptyTextSchema }),
      profile: z.object({ id: nonEmptyTextSchema, version: nonEmptyTextSchema.nullable(), hash: nonEmptyTextSchema }),
      cardPropertiesSha256: nonEmptyTextSchema.optional(),
    }),
  }),
]);
export type DeckDrawConsistency = z.infer<typeof deckDrawConsistencySchema>;

const manaPipCountsSchema = z.object({
  W: z.number().int().min(0),
  U: z.number().int().min(0),
  B: z.number().int().min(0),
  R: z.number().int().min(0),
  G: z.number().int().min(0),
});
const landEntryCountSchema = z.number().int().min(0);
export const deckManaPipsSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unknown") }),
  z.object({
    state: z.literal("known"),
    pips: manaPipCountsSchema,
    hybridPips: z.array(z.object({ colors: z.string().regex(/^[WUBRG]\/[WUBRG]$/), count: z.number().int().min(1) })),
    phyrexianPips: manaPipCountsSchema,
    sources: manaPipCountsSchema.optional(),
    lands: z.object({
      untapped: landEntryCountSchema,
      tapped: landEntryCountSchema,
      conditional: landEntryCountSchema,
      unknown: landEntryCountSchema,
    }),
    notCounted: z.object({ count: landEntryCountSchema, names: z.array(nonEmptyTextSchema) }),
  }),
]);
export type DeckManaPips = z.infer<typeof deckManaPipsSchema>;

// Exact deck artwork identity: a specific sourced face of a specific printing.
// `faceIndex` uses the catalog-supported range (-1 through 20), matching the
// printing-art wire contract and the guarded image route. It never resolves by
// name, Oracle identity, or a face index alone.
export const deckArtworkRefSchema = z
  .object({
    printingId: printingIdSchema,
    faceIndex: z.number().int().min(-1).max(20),
  })
  .strict();
export type DeckArtworkRef = z.infer<typeof deckArtworkRefSchema>;

export const deckPrintingConstraintSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unlocked") }).strict(),
  z
    .object({
      state: z.literal("printing"),
      printingId: printingIdSchema,
      finish: z.discriminatedUnion("state", [
        z.object({ state: z.literal("any") }).strict(),
        z.object({ state: z.literal("exact"), value: finishSchema }).strict(),
      ]),
    })
    .strict(),
]);

// A token stored with a deck revision keeps its exact printing, not just a name.
export const deckTokenSchema = z
  .object({
    relatedScryfallId: printingIdSchema,
    /** The derived token this stored printing replaced; the display hides that exact token. */
    replaces: printingIdSchema.optional(),
    name: nonEmptyTextSchema.max(500),
    typeLine: nonEmptyTextSchema.max(500).optional(),
    image: z
      .object({
        printingId: printingIdSchema,
        faceIndex: z.number().int().min(-1).max(20),
      })
      .strict()
      .optional(),
  })
  .strict();
export type DeckToken = z.infer<typeof deckTokenSchema>;

export const deckEntryIdentitySchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), oracleId: oracleIdSchema }).strict(),
  z
    .object({
      state: z.literal("unknown"),
      unresolvedId: unresolvedDeckIdentityIdSchema,
      reason: unknownReasonSchema,
      detail: z.string().trim().min(1).max(500).optional(),
    })
    .strict(),
]);

export const deckEntrySchema = z
  .object({
    entryId: deckEntryIdSchema,
    board: deckBoardSchema,
    quantity: z.number().int().min(1).max(10_000),
    name: nonEmptyTextSchema.max(500),
    identity: deckEntryIdentitySchema,
    printing: deckPrintingConstraintSchema,
  })
  .strict()
  .superRefine((entry, context) => {
    if (entry.identity.state === "unknown" && entry.printing.state !== "unlocked") {
      context.addIssue({
        code: "custom",
        path: ["printing"],
        message: "An unresolved deck entry cannot lock a printing or finish",
      });
    }
  });

const preferenceTextSchema = knowledgeSchema(nonEmptyTextSchema.max(2_000));

const preferenceTextListSchema = knowledgeSchema(z.array(nonEmptyTextSchema.max(500)).max(100));

export const deckPreferenceSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    budget: knowledgeSchema(
      z
        .object({
          amount: moneySchema,
          scope: z.enum(["incremental-purchases", "full-deck"]),
        })
        .strict(),
    ),
    collectionMode: knowledgeSchema(z.enum(["owned-only", "collection-first", "unrestricted-catalog"])),
    availability: knowledgeSchema(z.enum(["preserve-assembled", "allow-explicit-transfers"])),
    strategy: preferenceTextSchema,
    normalizedStrategyTags: preferenceTextListSchema,
    powerIntent: knowledgeSchema(z.enum(["casual", "high-power", "competitive"]).or(nonEmptyTextSchema.max(100))),
    complexity: knowledgeSchema(z.enum(["low", "medium", "high", "unrestricted"])),
    proxies: knowledgeSchema(z.enum(["disallow", "allow-labeled-substitutes"])),
    infiniteCombos: knowledgeSchema(z.enum(["allow", "avoid-known", "prohibit-known"])),
    tutors: preferenceTextSchema,
    reservedList: knowledgeSchema(z.enum(["allow", "prefer-alternatives", "exclude"])),
    protectedCards: z
      .array(
        z
          .object({
            oracleId: oracleIdSchema,
            reason: nonEmptyTextSchema.max(500),
            printing: deckPrintingConstraintSchema,
          })
          .strict(),
      )
      .max(1_000),
    dislikedCards: z
      .array(
        z
          .object({
            oracleId: oracleIdSchema,
            reason: nonEmptyTextSchema.max(500),
          })
          .strict(),
      )
      .max(1_000),
    printingChoices: z
      .object({
        gameMedium: z.literal("paper"),
        preferredLanguages: preferenceTextListSchema,
        allowedFinishes: knowledgeSchema(z.array(finishSchema).max(3)),
        conditions: preferenceTextListSchema,
      })
      .strict(),
    socialPolicy: socialPolicySchema,
    // Old free-text table notes, kept exactly as stored and never parsed (#467).
    legacySocialPreferences: preferenceTextListSchema.optional(),
    legacyParsed: z.literal(false).optional(),
  })
  .strict()
  .refine(
    (preferences) => (preferences.legacySocialPreferences === undefined) === (preferences.legacyParsed === undefined),
    {
      path: ["legacyParsed"],
      message: "Legacy social preferences must be marked unparsed",
    },
  );

export const deckVersionSchema = z
  .object({
    versionId: deckVersionIdSchema,
    revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    previousVersionId: deckVersionIdSchema.nullable(),
    createdAt: timestampSchema,
    title: nonEmptyTextSchema.max(DECK_TITLE_MAX_LENGTH),
    format: deckFormatSchema,
    notes: z.string().max(20_000),
    preferences: deckPreferenceSnapshotSchema,
    entries: z.array(deckEntrySchema).max(20_000),
    // Older documents and fixtures have no tokens; they parse as an empty list.
    tokens: z.array(deckTokenSchema).max(10_000).default([]),
  })
  .strict()
  .superRefine((version, context) => {
    if ((version.revision === 1) !== (version.previousVersionId === null)) {
      context.addIssue({
        code: "custom",
        path: ["previousVersionId"],
        message: "Revision 1 must have no predecessor and later revisions must name one",
      });
    }
    if (version.previousVersionId === version.versionId) {
      context.addIssue({
        code: "custom",
        path: ["previousVersionId"],
        message: "A deck version cannot be its own predecessor",
      });
    }
    const ids = version.entries.map((entry) => entry.entryId);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: "custom",
        path: ["entries"],
        message: "Deck entry IDs must be unique within a version",
      });
    }
  });

const stringList = z.array(z.string());
export const storedBracketSchema = z.object({
  status: z.literal("ok"),
  bracket: z.object({
    low: z.number(),
    high: z.number(),
    text: z.string(),
    verdict: z.object({ status: z.enum(["known", "unknown"]), unchecked: stringList }),
    basis: z.string(),
    unknowns: stringList,
    warpReasons: stringList,
    levels: z.array(
      z.object({
        number: z.number(),
        status: z.enum(["flagged", "confirmed", "possible"]),
        rules: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            status: z.string(),
            detail: z.string(),
            source: z.string().optional(),
          }),
        ),
      }),
    ),
    gameChangers: z.array(z.object({ name: z.string(), quantity: z.number() })),
    sources: z.array(z.object({ name: z.string(), date: z.string().nullable() })),
    massLandDenialCount: z.number().optional(),
    extraTurnCount: z.number().optional(),
    twoCardComboCount: z.number().optional(),
    countCards: z
      .object({
        fastMana: stringList.optional(),
        tutors: stringList.optional(),
        massLandDenial: stringList.optional(),
        extraTurns: stringList.optional(),
        combos: stringList.optional(),
      })
      .optional(),
    why: stringList.optional(),
    combos: z
      .array(z.object({ cards: stringList, result: z.string().optional(), needsMore: z.literal(true).optional() }))
      .optional(),
    firm: z
      .object({
        bracket: z.number(),
        confidence: z.enum(["high", "medium", "low"]),
        reasons: stringList,
        unchecked: stringList,
      })
      .optional(),
    rulesVersion: z.string().optional(),
    winTurn: z
      .object({
        model: z.string(),
        calibrated: z.boolean(),
        turn: z.number(),
        early: z.number(),
        late: z.number(),
        confidence: z.enum(["high", "medium", "low"]),
        missing: stringList,
        components: z.array(z.object({ signal: z.string(), turns: z.number(), detail: z.string() })),
      })
      .optional(),
  }),
  pins: z.object({
    kit: z.object({ libSha256: z.string() }),
    cardData: z.object({ sha256: z.string() }),
    profile: z.object({ id: z.string(), version: z.string().nullable(), hash: z.string() }),
  }),
});

export const deckDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    deckId: deckIdSchema,
    createdAt: timestampSchema,
    version: deckVersionSchema,
    checks: z
      .object({
        validation: z.custom<z.infer<typeof storedDeckValidationResponseSchema>>(),
        bracket: storedBracketSchema
          .extend({ bracketAt: timestampSchema, identityStale: z.literal(true).optional() })
          .nullable(),
      })
      .optional(),
  })
  .strict();

export type DeckBoard = z.infer<typeof deckBoardSchema>;
export type DeckPrintingConstraint = z.infer<typeof deckPrintingConstraintSchema>;
export type DeckEntryIdentity = z.infer<typeof deckEntryIdentitySchema>;
export type DeckEntry = z.infer<typeof deckEntrySchema>;
export type DeckPreferenceSnapshot = z.infer<typeof deckPreferenceSnapshotSchema>;
export type DeckVersion = z.infer<typeof deckVersionSchema>;
export type DeckDocument = z.infer<typeof deckDocumentSchema>;

const boardOrder: Record<DeckBoard, number> = {
  commander: 0,
  mainboard: 1,
  sideboard: 2,
  companion: 3,
  considering: 4,
  maybeboard: 5,
};

function semanticEntryKey(entry: DeckEntry): string {
  const identity =
    entry.identity.state === "known" ? `known:${entry.identity.oracleId}` : `unknown:${entry.identity.unresolvedId}`;
  const printing =
    entry.printing.state === "unlocked"
      ? "unlocked"
      : `printing:${entry.printing.printingId}:${entry.printing.finish.state === "any" ? "any" : entry.printing.finish.value}`;
  return `${String(boardOrder[entry.board]).padStart(2, "0")}:${entry.board}:${identity}:${printing}`;
}

function compareStableText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortDeckTokens(tokens: readonly DeckToken[]): DeckToken[] {
  return [...tokens].sort(
    (left, right) =>
      compareStableText(left.name, right.name) ||
      compareStableText(left.typeLine ?? "", right.typeLine ?? "") ||
      compareStableText(left.relatedScryfallId, right.relatedScryfallId),
  );
}

export function canonicalizeDeckDocument(input: DeckDocument): DeckDocument {
  const document = deckDocumentSchema.parse(input);
  return {
    ...document,
    version: {
      ...document.version,
      entries: [...document.version.entries].sort((left, right) => {
        const semantic = compareStableText(semanticEntryKey(left), semanticEntryKey(right));
        return semantic !== 0 ? semantic : compareStableText(left.entryId, right.entryId);
      }),
      tokens: sortDeckTokens(document.version.tokens),
    },
  };
}

export function serializeDeckDocument(input: DeckDocument): string {
  return `${JSON.stringify(canonicalizeDeckDocument(input), null, 2)}\n`;
}

export function parseDeckDocument(input: string): DeckDocument {
  let value: unknown;
  try {
    value = JSON.parse(input) as unknown;
  } catch (error) {
    throw new Error("Deck document is not valid JSON", { cause: error });
  }
  return canonicalizeDeckDocument(deckDocumentSchema.parse(value));
}

export interface DeckEntryQuantityChange {
  key: string;
  name: string;
  beforeEntryId?: DeckEntry["entryId"];
  afterEntryId?: DeckEntry["entryId"];
  board: DeckBoard;
  identity: DeckEntryIdentity;
  printing: DeckPrintingConstraint;
  beforeQuantity: number;
  afterQuantity: number;
}

export interface DeckVersionComparison {
  deckId: DeckDocument["deckId"];
  beforeVersionId: DeckVersion["versionId"];
  afterVersionId: DeckVersion["versionId"];
  entryChanges: DeckEntryQuantityChange[];
  titleChanged: boolean;
  notesChanged: boolean;
  preferencesChanged: boolean;
  tokensChanged: boolean;
}

interface AggregatedEntry {
  entry: DeckEntry;
  quantity: number;
}

function aggregateEntries(entries: DeckEntry[]): Map<string, AggregatedEntry> {
  const result = new Map<string, AggregatedEntry>();
  for (const entry of entries) {
    const key = semanticEntryKey(entry);
    const current = result.get(key);
    result.set(key, { entry, quantity: (current?.quantity ?? 0) + entry.quantity });
  }
  return result;
}

export function compareDeckVersions(beforeInput: DeckDocument, afterInput: DeckDocument): DeckVersionComparison {
  const before = deckDocumentSchema.parse(beforeInput);
  const after = deckDocumentSchema.parse(afterInput);
  if (before.deckId !== after.deckId) {
    throw new Error("Deck versions can only be compared within the same stable deck identity");
  }

  const beforeEntries = aggregateEntries(before.version.entries);
  const afterEntries = aggregateEntries(after.version.entries);
  const keys = [...new Set([...beforeEntries.keys(), ...afterEntries.keys()])].sort();
  const entryChanges = keys.flatMap((key) => {
    const beforeEntry = beforeEntries.get(key);
    const afterEntry = afterEntries.get(key);
    const beforeQuantity = beforeEntry?.quantity ?? 0;
    const afterQuantity = afterEntry?.quantity ?? 0;
    if (beforeQuantity === afterQuantity) return [];
    const exemplar = afterEntry?.entry ?? beforeEntry?.entry;
    if (!exemplar) throw new Error("Deck comparison lost an entry exemplar");
    return [
      {
        key,
        name: exemplar.name,
        beforeEntryId: beforeEntry?.entry.entryId,
        afterEntryId: afterEntry?.entry.entryId,
        board: exemplar.board,
        identity: exemplar.identity,
        printing: exemplar.printing,
        beforeQuantity,
        afterQuantity,
      },
    ];
  });

  return {
    deckId: before.deckId,
    beforeVersionId: before.version.versionId,
    afterVersionId: after.version.versionId,
    entryChanges,
    titleChanged: before.version.title !== after.version.title,
    notesChanged: before.version.notes !== after.version.notes,
    preferencesChanged: JSON.stringify(before.version.preferences) !== JSON.stringify(after.version.preferences),
    tokensChanged:
      JSON.stringify(sortDeckTokens(before.version.tokens)) !== JSON.stringify(sortDeckTokens(after.version.tokens)),
  };
}
