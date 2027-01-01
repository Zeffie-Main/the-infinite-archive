import { z } from "zod";
import { commanderRulesSourceSchema, validateCommanderRulesProfileSources } from "./commander-legality.js";
import { dateSchema, nonEmptyTextSchema, sha256Schema, snapshotIdSchema, timestampSchema } from "./values.js";

export const commanderProfileIdSchema = z.string().min(1).max(100);

export const commanderProfileSetupUnavailableReasonSchema = nonEmptyTextSchema.max(100);

export const commanderProfileStatusQuerySchema = z.strictObject({});

export const commanderProfileExpectedProfileHeadSchema = z.strictObject({
  profileId: commanderProfileIdSchema,
  updatedAt: z.string().min(1).max(256),
});
export type CommanderProfileExpectedProfileHead = z.infer<typeof commanderProfileExpectedProfileHeadSchema>;

const candidateSummaryObjectSchema = z.strictObject({
  profileId: commanderProfileIdSchema,
  effectiveDate: dateSchema,
  artifactSha256: sha256Schema,
  sources: z.array(commanderRulesSourceSchema).min(1).max(4),
  bannedCardCount: z.number().int().min(1).max(500),
  conditionalRestrictionCount: z.number().int().nonnegative().max(50),
});
function validateSources(summary: z.infer<typeof candidateSummaryObjectSchema>, context: z.RefinementCtx) {
  validateCommanderRulesProfileSources(summary.sources, summary.effectiveDate, context);
}
export const commanderProfileCandidateSummarySchema = candidateSummaryObjectSchema.superRefine(validateSources);
export type CommanderProfileCandidateSummary = z.infer<typeof commanderProfileCandidateSummarySchema>;

export const commanderProfileInstalledSummarySchema = candidateSummaryObjectSchema
  .extend({
    catalogSourceSnapshotId: snapshotIdSchema,
    factsSourceSnapshotId: snapshotIdSchema.nullable(),
    installedAt: timestampSchema,
  })
  .superRefine(validateSources);
export type CommanderProfileInstalledSummary = z.infer<typeof commanderProfileInstalledSummarySchema>;

export const commanderProfileSetupSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("ready") }),
  z.strictObject({
    state: z.literal("unavailable"),
    reason: commanderProfileSetupUnavailableReasonSchema,
  }),
]);
export type CommanderProfileSetup = z.infer<typeof commanderProfileSetupSchema>;

/** Last automatic or explicit check, plus the pending dated candidate it selected. */
export const commanderProfileActivationOutcomeSchema = z.enum([
  "not-checked",
  "applied",
  "already-applied",
  "not-applied",
  "install",
  "no-op",
  "pending",
  "older",
  "ambiguous",
  "clock-invalid",
  "refuse",
  "failed",
]);
export type CommanderProfileActivationOutcome = z.infer<typeof commanderProfileActivationOutcomeSchema>;

export const commanderProfilePendingEditionSchema = z.strictObject({
  profileId: commanderProfileIdSchema,
  effectiveDate: dateSchema,
});
export type CommanderProfilePendingEdition = z.infer<typeof commanderProfilePendingEditionSchema>;

export const commanderProfileActivationStatusSchema = z.strictObject({
  outcome: commanderProfileActivationOutcomeSchema,
  reason: commanderProfileSetupUnavailableReasonSchema.nullable(),
  lastCheckedAt: timestampSchema.nullable(),
  pending: commanderProfilePendingEditionSchema.nullable(),
  advanceAvailable: z.boolean(),
});
export type CommanderProfileActivationStatus = z.infer<typeof commanderProfileActivationStatusSchema>;

const commanderProfileAvailableStatusSchema = z.strictObject({
  state: z.literal("available"),
  active: commanderProfileInstalledSummarySchema.nullable(),
  candidate: commanderProfileCandidateSummarySchema.nullable(),
  setup: commanderProfileSetupSchema,
  activation: commanderProfileActivationStatusSchema.optional(),
});

const commanderProfileUnavailableStatusSchema = z.strictObject({
  state: z.literal("unavailable"),
  reason: z.literal("profile-storage-unavailable"),
  active: z.null(),
  candidate: commanderProfileCandidateSummarySchema.nullable(),
  setup: z.strictObject({
    state: z.literal("unavailable"),
    reason: commanderProfileSetupUnavailableReasonSchema,
  }),
  activation: commanderProfileActivationStatusSchema.optional(),
});

export const commanderProfileSetupStatusSchema = z.discriminatedUnion("state", [
  commanderProfileAvailableStatusSchema,
  commanderProfileUnavailableStatusSchema,
]);
export type CommanderProfileSetupStatus = z.infer<typeof commanderProfileSetupStatusSchema>;

export const commanderProfileCheckRequestSchema = z.strictObject({});

export const commanderProfileCheckResponseSchema = z.strictObject({
  state: z.literal("checked"),
  outcome: commanderProfileActivationOutcomeSchema,
  reason: commanderProfileSetupUnavailableReasonSchema.nullable(),
  lastCheckedAt: timestampSchema,
  pending: commanderProfilePendingEditionSchema.nullable(),
});
export type CommanderProfileCheckResponse = z.infer<typeof commanderProfileCheckResponseSchema>;

export const commanderProfileAdvanceBodySchema = z.strictObject({
  expectedProfileHead: commanderProfileExpectedProfileHeadSchema,
});
export type CommanderProfileAdvanceBody = z.infer<typeof commanderProfileAdvanceBodySchema>;

export const commanderProfileAdvanceResponseSchema = z.strictObject({
  state: z.literal("advanced"),
  active: commanderProfileInstalledSummarySchema,
});
export type CommanderProfileAdvanceResponse = z.infer<typeof commanderProfileAdvanceResponseSchema>;
