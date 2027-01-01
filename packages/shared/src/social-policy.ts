import { z } from "zod";
import { nonEmptyTextSchema } from "./values.js";

// Mirrors packages/deck-kit/lib/social-policy.mjs (#38): the same keys, enums and strict
// rejection. A preference only ranks; `excludedCards` is the one hard exclusion.
const socialPreferenceSchema = z.enum(["neutral", "avoid", "prefer"]);

export const socialPolicySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    state: z.enum(["neutral", "set"]),
    massLandDenial: socialPreferenceSchema,
    chainedExtraTurns: socialPreferenceSchema,
    comboTolerance: socialPreferenceSchema,
    saltFlags: z.strictObject({ stax: socialPreferenceSchema, freeInteraction: socialPreferenceSchema }),
    excludedCards: z.array(nonEmptyTextSchema.max(1_000)).max(1_000),
  })
  .superRefine((policy, ctx) => {
    const neutral =
      policy.massLandDenial === "neutral" &&
      policy.chainedExtraTurns === "neutral" &&
      policy.comboTolerance === "neutral" &&
      policy.saltFlags.stax === "neutral" &&
      policy.saltFlags.freeInteraction === "neutral" &&
      policy.excludedCards.length === 0;
    if (neutral !== (policy.state === "neutral"))
      ctx.addIssue({ code: "custom", path: ["state"], message: "Policy state must match its fields" });
  });

export type SocialPolicy = z.infer<typeof socialPolicySchema>;

export function neutralSocialPolicy(): SocialPolicy {
  return {
    schemaVersion: 1,
    state: "neutral",
    massLandDenial: "neutral",
    chainedExtraTurns: "neutral",
    comboTolerance: "neutral",
    saltFlags: { stax: "neutral", freeInteraction: "neutral" },
    excludedCards: [],
  };
}
