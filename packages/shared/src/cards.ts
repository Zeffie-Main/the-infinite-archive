import { z } from "zod";
import { finishSchema, priceObservationSchema } from "./money.js";
import { sourceSnapshotRefSchema } from "./source.js";
import {
  dateSchema,
  knowledgeSchema,
  nonEmptyTextSchema,
  oracleIdSchema,
  printingIdSchema,
  snapshotIdSchema,
} from "./values.js";

export function normalizeCatalogName(value: string): string {
  const compatibilityForm = value.normalize("NFKD");
  const alphanumeric = compatibilityForm
    .replace(/\p{M}+/gu, "")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
  if (alphanumeric) return alphanumeric;
  return value.normalize("NFKC").toLocaleLowerCase("en-US").trim().replace(/\s+/g, " ");
}

export const colorSchema = z.enum(["W", "U", "B", "R", "G"]);
export const raritySchema = z.enum(["common", "uncommon", "rare", "mythic", "special", "bonus"]);
const uniqueColorsSchema = z
  .array(colorSchema)
  .max(5)
  .refine((values) => new Set(values).size === values.length, "Colors must be unique");

const rulesTextSchema = z.string().max(20_000);
const characteristicSchema = knowledgeSchema(z.string().max(100));

// One sourced text-box fact. A known empty string is a legitimate blank box and
// must never be converted into an unknown state. Reason values are closed.
export const cardTextFactSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), value: z.string().max(20_000) }).strict(),
  z
    .object({
      state: z.literal("unknown"),
      reason: z.enum(["not-in-source", "not-applicable", "unresolved"]),
      detail: z.string().max(500).optional(),
    })
    .strict(),
]);
export type CardTextFact = z.infer<typeof cardTextFactSchema>;

// Printing/language-specific printed and flavor facts for one logical text face.
export const printingFaceFactSchema = z
  .object({
    faceIndex: z.number().int().min(0).max(20),
    printedText: cardTextFactSchema,
    flavorText: cardTextFactSchema,
  })
  .strict();
export type PrintingFaceFact = z.infer<typeof printingFaceFactSchema>;

// Separate provenance for a fact joined from Oracle versus printing storage.
export const textSourceSnapshotSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), value: snapshotIdSchema }).strict(),
  z
    .object({
      state: z.literal("unknown"),
      reason: z.enum(["not-in-source", "not-applicable", "unresolved"]),
    })
    .strict(),
]);
export type TextSourceSnapshot = z.infer<typeof textSourceSnapshotSchema>;

// The browser-facing text-face projection for one exact printing and logical face.
export const printingTextFaceSchema = z
  .object({
    faceIndex: z.number().int().min(0).max(20),
    oracleText: cardTextFactSchema,
    printedText: cardTextFactSchema,
    flavorText: cardTextFactSchema,
    oracleSource: textSourceSnapshotSchema,
    printingSource: textSourceSnapshotSchema,
  })
  .strict();
export type PrintingTextFace = z.infer<typeof printingTextFaceSchema>;

export const cardFaceSchema = z
  .object({
    faceIndex: z.number().int().min(0).max(20),
    name: nonEmptyTextSchema.max(500),
    manaCost: knowledgeSchema(z.string().max(500)),
    typeLine: knowledgeSchema(nonEmptyTextSchema.max(500)),
    oracleText: knowledgeSchema(rulesTextSchema),
    colors: knowledgeSchema(uniqueColorsSchema),
    power: characteristicSchema,
    toughness: characteristicSchema,
    loyalty: characteristicSchema,
    defense: characteristicSchema,
  })
  .strict();

export const oracleCardSchema = z
  .object({
    schemaVersion: z.literal(1),
    oracleId: oracleIdSchema,
    name: nonEmptyTextSchema.max(500),
    layout: nonEmptyTextSchema.max(100),
    colorIdentity: uniqueColorsSchema,
    // Optional for legacy normalized fixtures/snapshots. Fresh ingestion
    // records the provider's explicit card-level mana value when available.
    manaValue: knowledgeSchema(z.number().finite().nonnegative()).optional(),
    faces: z
      .array(cardFaceSchema)
      .min(1)
      .max(21)
      .refine(
        (faces) => new Set(faces.map((face) => face.faceIndex)).size === faces.length,
        "Face indexes must be unique",
      ),
    source: sourceSnapshotRefSchema,
  })
  .strict();

const setCodeSchema = z.string().regex(/^[a-z0-9]{1,16}$/, "Expected a lowercase alphanumeric set code");
const languageCodeSchema = z.string().regex(/^[a-z]{2,3}$/, "Expected a lowercase two- or three-letter language code");
const collectorNumberSchema = z.string().min(1).max(100);
export const imageStatusSchema = z.enum(["missing", "placeholder", "lowres", "highres_scan"]);
const imageUriSchema = z.url().refine((value) => value.startsWith("https://"), "Image URI must use HTTPS");

export const printingImageSchema = z
  .object({
    faceIndex: z.number().int().min(-1).max(20),
    status: imageStatusSchema,
    smallUri: knowledgeSchema(imageUriSchema),
    normalUri: knowledgeSchema(imageUriSchema),
  })
  .strict();

/**
 * Scryfall's own printing-kind facts, each known or explicitly unknown (a feed
 * row that omits a flag never becomes `false`). Optional for legacy snapshots.
 */
export const printingFlagsSchema = z
  .object({
    promo: knowledgeSchema(z.boolean()),
    promoTypes: knowledgeSchema(z.array(nonEmptyTextSchema.max(100)).max(50)),
    fullArt: knowledgeSchema(z.boolean()),
    borderColor: knowledgeSchema(nonEmptyTextSchema.max(50)),
    frameEffects: knowledgeSchema(z.array(nonEmptyTextSchema.max(100)).max(50)),
    setType: knowledgeSchema(nonEmptyTextSchema.max(100)),
    variation: knowledgeSchema(z.boolean()),
  })
  .strict();

export const printingSchema = z
  .object({
    schemaVersion: z.literal(1),
    printingId: printingIdSchema,
    oracleId: knowledgeSchema(oracleIdSchema),
    name: nonEmptyTextSchema.max(500),
    setCode: setCodeSchema,
    setName: nonEmptyTextSchema.max(500),
    collectorNumber: collectorNumberSchema,
    language: languageCodeSchema,
    releasedAt: knowledgeSchema(dateSchema),
    rarity: knowledgeSchema(raritySchema),
    finishes: z
      .array(finishSchema)
      .max(3)
      .refine((values) => new Set(values).size === values.length, "Finishes must be unique"),
    games: z.array(z.enum(["paper", "arena", "mtgo"]).or(nonEmptyTextSchema.max(50))).max(20),
    flags: printingFlagsSchema.optional(),
    images: z
      .array(printingImageSchema)
      .min(1)
      .max(21)
      .refine(
        (images) => new Set(images.map((image) => image.faceIndex)).size === images.length,
        "Image face indexes must be unique",
      ),
    textFaces: z
      .array(printingFaceFactSchema)
      .min(1)
      .max(21)
      .refine(
        (faces) => new Set(faces.map((face) => face.faceIndex)).size === faces.length,
        "Text face indexes must be unique",
      ),
    prices: z.array(priceObservationSchema).max(20),
    source: sourceSnapshotRefSchema,
  })
  .strict();

/** Where a card or printing exists, from the source's own `games` list. */
export const cardPlatformSchema = z.enum(["paper", "arena", "mtgo"]);
/** `rebalanced` only when the source marks it; `unknown` when no listed game is recognized. */
export const cardVersionKindSchema = z.enum(["paper", "digital-only", "rebalanced", "unknown"]);
/** Absent or unrecognized facts read as unknown, never as paper. */
export const cardVersionFactsSchema = z.object({
  platforms: z.array(cardPlatformSchema).max(3).catch([]),
  versionKind: cardVersionKindSchema.catch("unknown"),
});

/** The labels that set a digital card apart. Paper and unknown cards have none. */
export function cardVersionLabels(facts: Partial<CardVersionFacts>): string[] {
  if (facts.versionKind !== "digital-only" && facts.versionKind !== "rebalanced") return [];
  return [
    ...(facts.platforms?.includes("arena") ? ["Arena"] : []),
    ...(facts.platforms?.includes("mtgo") ? ["MTGO"] : []),
    ...(facts.versionKind === "rebalanced" ? ["Rebalanced"] : []),
  ];
}

/** Why this card or printing can't join a paper deck or wishlist; undefined when it can. */
export function paperRefusal(
  facts: Partial<CardVersionFacts>,
  subject: "card" | "printing" = "card",
): string | undefined {
  if (facts.versionKind === undefined || facts.versionKind === "paper") return undefined;
  const places = cardVersionLabels({ ...facts, versionKind: "digital-only" }).join(" and ");
  return places && facts.versionKind !== "unknown"
    ? `This ${subject} is only on ${places}, so it can't go in a paper deck or wishlist.`
    : `No paper version of this ${subject} is known, so it can't go in a paper deck or wishlist.`;
}

export type CardPlatform = z.infer<typeof cardPlatformSchema>;
export type CardVersionFacts = z.infer<typeof cardVersionFactsSchema>;
export type CardFace = z.infer<typeof cardFaceSchema>;
export type OracleCard = z.infer<typeof oracleCardSchema>;
export type Printing = z.infer<typeof printingSchema>;
export type PrintingFlags = z.infer<typeof printingFlagsSchema>;
export type PrintingImage = z.infer<typeof printingImageSchema>;
export type ImageStatus = z.infer<typeof imageStatusSchema>;
export type Rarity = z.infer<typeof raritySchema>;
