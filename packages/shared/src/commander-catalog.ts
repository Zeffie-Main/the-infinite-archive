import { z } from "zod";
import { colorSchema } from "./cards.js";
import { commanderCompanionPredicateInputsSchema, legalityFactSchema } from "./commander-legality.js";
import { nonEmptyTextSchema, oracleIdSchema, printingIdSchema, snapshotIdSchema } from "./values.js";

const uniqueValues = <T extends z.ZodType>(valueSchema: T, max = 50) =>
  z
    .array(valueSchema)
    .max(max)
    .refine((values) => new Set(values).size === values.length, "Values must be unique");

const uniqueColorsSchema = z
  .array(colorSchema)
  .max(5)
  .refine((values) => new Set(values).size === values.length, "Colors must be unique");

const characteristicTextSchema = z.string().max(20_000);
const characteristicValueSchema = z.string().max(100);
const basicLandTypeSchema = z.enum(["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"]);

export const commanderCatalogCharacteristicSchema = z
  .object({
    faceIndex: z.number().int().min(0).max(20),
    role: z.enum(["single", "front", "back", "split-part", "adventure", "meld-part", "meld-result", "alternative"]),
    englishName: nonEmptyTextSchema.max(500),
    manaCost: legalityFactSchema(z.string().max(500)),
    manaValue: legalityFactSchema(z.number().finite().nonnegative()),
    typeLine: legalityFactSchema(nonEmptyTextSchema.max(500)),
    oracleText: legalityFactSchema(characteristicTextSchema),
    colors: legalityFactSchema(uniqueColorsSchema),
    colorIndicator: legalityFactSchema(uniqueColorsSchema),
    power: legalityFactSchema(characteristicValueSchema),
    toughness: legalityFactSchema(characteristicValueSchema),
  })
  .strict();

export type CommanderCatalogCharacteristic = z.infer<typeof commanderCatalogCharacteristicSchema>;

export const commanderCatalogAlternativeLinkSchema = z
  .object({
    kind: z.enum(["meld-part", "meld-result", "combo-piece", "other"]),
    sourcePrintingId: printingIdSchema,
    englishName: nonEmptyTextSchema.max(500),
    typeLine: legalityFactSchema(nonEmptyTextSchema.max(500)),
  })
  .strict();

export const commanderPairingInputSchema = z.discriminatedUnion("kind", [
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
]);

export const commanderPermissionInputSchema = z.enum(["can-be-commander", "can-be-one-of-commanders"]);

export const commanderCopyPermissionInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default-single") }).strict(),
  z.object({ kind: z.literal("any-number"), targetEnglishName: nonEmptyTextSchema.max(500) }).strict(),
  z
    .object({
      kind: z.literal("up-to"),
      maximum: z.number().int().positive().max(10_000),
      targetEnglishName: nonEmptyTextSchema.max(500),
    })
    .strict(),
]);

export const commanderPreGameChoiceInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z
    .object({
      kind: z.literal("choose-color"),
      minimum: z.number().int().min(1).max(5),
      maximum: z.number().int().min(1).max(5),
    })
    .strict()
    .refine((value) => value.minimum <= value.maximum, "Minimum choice count cannot exceed maximum"),
]);

/**
 * Provider-neutral legality inputs projected from one immutable catalog
 * snapshot. This contract intentionally carries source availability rather
 * than converting absent provider fields into negative facts.
 */
export const commanderCatalogLegalityProjectionSchema = z
  .object({
    schemaVersion: z.literal(1),
    oracleId: oracleIdSchema,
    sourceSnapshotId: snapshotIdSchema,
    englishName: nonEmptyTextSchema.max(500),
    layout: legalityFactSchema(nonEmptyTextSchema.max(100)),
    characteristics: z.array(commanderCatalogCharacteristicSchema).min(1).max(21),
    characteristicsComplete: legalityFactSchema(z.boolean()),
    alternativeLinks: legalityFactSchema(z.array(commanderCatalogAlternativeLinkSchema).max(100)),
    colorIdentity: legalityFactSchema(uniqueColorsSchema),
    producedMana: legalityFactSchema(uniqueValues(z.enum(["W", "U", "B", "R", "G", "C"]))),
    preGameChoice: legalityFactSchema(commanderPreGameChoiceInputSchema),
    interchangeableNames: legalityFactSchema(uniqueValues(nonEmptyTextSchema.max(500)).min(1)),
    commanderPermissions: legalityFactSchema(uniqueValues(commanderPermissionInputSchema)),
    basicLandTypes: legalityFactSchema(uniqueValues(basicLandTypeSchema)),
    pairing: legalityFactSchema(z.array(commanderPairingInputSchema).max(10)),
    copyPermission: legalityFactSchema(commanderCopyPermissionInputSchema),
    companionPredicateInputs: commanderCompanionPredicateInputsSchema,
  })
  .strict()
  .superRefine((projection, context) => {
    const indexes = projection.characteristics.map((characteristic) => characteristic.faceIndex);
    if (new Set(indexes).size !== indexes.length) {
      context.addIssue({
        code: "custom",
        path: ["characteristics"],
        message: "Characteristic face indexes must be unique",
      });
    }
    if (
      projection.interchangeableNames.state === "known" &&
      !projection.interchangeableNames.value.includes(projection.englishName)
    ) {
      context.addIssue({
        code: "custom",
        path: ["interchangeableNames"],
        message: "Interchangeable names must include the canonical English name",
      });
    }
  });

export type CommanderCatalogLegalityProjection = z.infer<typeof commanderCatalogLegalityProjectionSchema>;
