import { describe, expect, it } from "vitest";
import {
  commanderProfileActivationStatusSchema,
  commanderProfileAdvanceBodySchema,
  commanderProfileCandidateSummarySchema,
  commanderProfileCheckResponseSchema,
  commanderProfileExpectedProfileHeadSchema,
  commanderProfilePendingEditionSchema,
  commanderProfileSetupStatusSchema,
} from "./commander-profile-setup.js";

const hash = "a".repeat(64);
const candidate = {
  profileId: "authored-profile",
  effectiveDate: "2026-09-25",
  artifactSha256: hash,
  bannedCardCount: 2,
  conditionalRestrictionCount: 1,
  sources: ["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"].map((kind) => ({
    kind,
    url: `https://example.invalid/${kind}`,
    retrievedAt: "2026-09-26T00:00:00Z",
    declaredEffectiveDate: "2026-09-25",
    contentSha256: hash,
  })),
};

describe("Commander profile setup wire contracts", () => {
  it("preserves exact stored profile head text, including historical date-only timestamps", () => {
    const head = { profileId: " Authored-ID ", updatedAt: "2026-09-28" };
    expect(commanderProfileExpectedProfileHeadSchema.parse(head)).toEqual(head);
    expect(commanderProfileExpectedProfileHeadSchema.safeParse({ ...head, namespace: "private" }).success).toBe(false);
  });

  it("rejects repeated sources and effective-date disagreement", () => {
    expect(commanderProfileCandidateSummarySchema.safeParse(candidate).success).toBe(true);
    expect(
      commanderProfileCandidateSummarySchema.safeParse({
        ...candidate,
        sources: [...candidate.sources.slice(0, 3), candidate.sources[0]],
      }).success,
    ).toBe(false);
    expect(
      commanderProfileCandidateSummarySchema.safeParse({
        ...candidate,
        effectiveDate: "2026-09-24",
      }).success,
    ).toBe(false);
  });

  it("carries the typed activation outcome, reason, pending date and advance flag", () => {
    const activation = {
      outcome: "pending" as const,
      reason: null,
      lastCheckedAt: "2026-10-01T12:00:00Z",
      pending: { profileId: "commander-rules-2026-11", effectiveDate: "2026-11-10" },
      advanceAvailable: false,
    };
    expect(commanderProfileActivationStatusSchema.parse(activation)).toEqual(activation);
    expect(commanderProfilePendingEditionSchema.safeParse(activation.pending).success).toBe(true);
    expect(commanderProfileActivationStatusSchema.safeParse({ ...activation, outcome: "invented" }).success).toBe(
      false,
    );
    expect(commanderProfileActivationStatusSchema.safeParse({ ...activation, reason: "" }).success).toBe(false);
    expect(
      commanderProfileSetupStatusSchema.safeParse({
        state: "available",
        active: null,
        candidate,
        setup: { state: "ready" },
        activation,
      }).success,
    ).toBe(true);
    expect(
      commanderProfileSetupStatusSchema.safeParse({
        state: "available",
        active: null,
        candidate,
        setup: { state: "ready" },
        activation: { ...activation, unexpected: true },
      }).success,
    ).toBe(false);
  });

  it("keeps the check and advance request/response contracts exact", () => {
    const checked = {
      state: "checked" as const,
      outcome: "applied" as const,
      reason: null,
      lastCheckedAt: "2026-10-01T12:00:00Z",
      pending: null,
    };
    expect(commanderProfileCheckResponseSchema.parse(checked)).toEqual(checked);
    expect(commanderProfileCheckResponseSchema.safeParse({ ...checked, artifact: {} }).success).toBe(false);
    expect(
      commanderProfileAdvanceBodySchema.parse({
        expectedProfileHead: { profileId: "installed-profile", updatedAt: "2026-10-01T12:00:00Z" },
      }).expectedProfileHead.profileId,
    ).toBe("installed-profile");
    expect(commanderProfileAdvanceBodySchema.safeParse({}).success).toBe(false);
    expect(
      commanderProfileAdvanceBodySchema.safeParse({
        expectedProfileHead: { profileId: "installed-profile", updatedAt: "2026-10-01T12:00:00Z", extra: true },
      }).success,
    ).toBe(false);
  });
});
