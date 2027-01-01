import { describe, expect, it } from "vitest";
import { buildabilityOptionsSchema } from "./deck-buildability.js";
import { deckPreferenceSnapshotSchema } from "./decks.js";
import { neutralSocialPolicy, socialPolicySchema } from "./social-policy.js";

const set = {
  ...neutralSocialPolicy(),
  state: "set" as const,
  massLandDenial: "avoid" as const,
  saltFlags: { stax: "prefer" as const, freeInteraction: "neutral" as const },
  excludedCards: ["Armageddon"],
};

describe("#467 socialPolicySchema", () => {
  it("accepts an explicit neutral policy and a set policy unchanged", () => {
    expect(socialPolicySchema.parse(neutralSocialPolicy())).toEqual(neutralSocialPolicy());
    expect(socialPolicySchema.parse(set)).toEqual(set);
  });

  it("rejects a blank or partial policy, bad enums, unknown keys and bad exclusions", () => {
    const { saltFlags: _salt, ...missing } = neutralSocialPolicy();
    for (const bad of [
      {},
      missing,
      { ...set, massLandDenial: "exclude" },
      { ...set, extra: true },
      { ...set, saltFlags: { stax: "avoid", freeInteraction: "neutral", extra: "avoid" } },
      { ...set, excludedCards: "Armageddon" },
      { ...set, excludedCards: ["  "] },
      { ...set, state: "neutral" },
      { ...neutralSocialPolicy(), state: "set" },
    ])
      expect(socialPolicySchema.safeParse(bad).success).toBe(false);
  });

  it("makes excludedCards the only list a policy carries; avoid never names a card", () => {
    expect(Object.keys(socialPolicySchema.parse(set)).sort()).toEqual([
      "chainedExtraTurns",
      "comboTolerance",
      "excludedCards",
      "massLandDenial",
      "saltFlags",
      "schemaVersion",
      "state",
    ]);
  });
});

describe("#467 preference snapshot legacy text", () => {
  const unknown = { state: "unknown", reason: "not-provided" };
  const snapshot = {
    schemaVersion: 1,
    budget: unknown,
    collectionMode: unknown,
    availability: unknown,
    strategy: unknown,
    normalizedStrategyTags: unknown,
    powerIntent: unknown,
    complexity: unknown,
    proxies: unknown,
    infiniteCombos: unknown,
    tutors: unknown,
    reservedList: unknown,
    protectedCards: [],
    dislikedCards: [],
    printingChoices: {
      gameMedium: "paper",
      preferredLanguages: unknown,
      allowedFinishes: unknown,
      conditions: unknown,
    },
    socialPolicy: neutralSocialPolicy(),
  };

  it("accepts a policy alone or with legacy text marked unparsed, never the old key or a lone half", () => {
    const legacy = { state: "known", value: ["friends dislike land destruction"] };
    expect(deckPreferenceSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(
      deckPreferenceSnapshotSchema.safeParse({ ...snapshot, legacySocialPreferences: legacy, legacyParsed: false })
        .success,
    ).toBe(true);
    expect(deckPreferenceSnapshotSchema.safeParse({ ...snapshot, legacySocialPreferences: legacy }).success).toBe(
      false,
    );
    expect(deckPreferenceSnapshotSchema.safeParse({ ...snapshot, legacyParsed: false }).success).toBe(false);
    expect(deckPreferenceSnapshotSchema.safeParse({ ...snapshot, socialPreferences: unknown }).success).toBe(false);
    const { socialPolicy: _policy, ...noPolicy } = snapshot;
    expect(deckPreferenceSnapshotSchema.safeParse(noPolicy).success).toBe(false);
  });
});

describe("#467 buildability poolMode", () => {
  const base = {
    boards: [],
    includeBasicLands: false,
    useSpecifiedVersions: false,
    lookInOtherDecks: false,
    allowProxies: false,
    languages: null,
  };
  const id = "10000000-0000-4000-8000-000000000001";

  it("needs collections only in collections mode and keeps the legacy shape valid", () => {
    expect(buildabilityOptionsSchema.safeParse({ ...base, poolMode: "collections", collectionIds: [] }).success).toBe(
      false,
    );
    expect(buildabilityOptionsSchema.safeParse({ ...base, poolMode: "collections", collectionIds: [id] }).success).toBe(
      true,
    );
    for (const poolMode of ["not-requested", "catalog"])
      expect(buildabilityOptionsSchema.safeParse({ ...base, poolMode, collectionIds: [] }).success).toBe(true);
    expect(buildabilityOptionsSchema.safeParse({ ...base, collectionIds: [id] }).success).toBe(true);
    expect(buildabilityOptionsSchema.safeParse({ ...base, collectionIds: [] }).success).toBe(true);
    expect(buildabilityOptionsSchema.safeParse({ ...base, poolMode: "owned", collectionIds: [] }).success).toBe(false);
  });
});
