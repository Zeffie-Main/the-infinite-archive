import { describe, expect, it } from "vitest";
import { buildabilityOptionsSchema } from "./deck-buildability.js";
import { isInternalCollectionNamespace } from "./named-collections.js";
import {
  registeredDeckDisassembleRequestSchema,
  registeredDeckDisplayName,
  registeredDeckRegistrationApplyRequestSchema,
  registeredDeckRegistrationPlanSchema,
  registeredDeckRegistrationRequestSchema,
  registeredDeckSourceNamespace,
} from "./registered-decks.js";

const deckId = "10000000-0000-4000-8000-000000000001";
const versionId = "20000000-0000-4000-8000-000000000001";
const options = buildabilityOptionsSchema.parse({
  collectionIds: [],
  boards: ["commander", "mainboard"],
  includeBasicLands: true,
  useSpecifiedVersions: true,
  lookInOtherDecks: false,
  allowProxies: false,
  languages: null,
});
const review = {
  version: 1 as const,
  storeId: "store",
  generationId: "generation",
  dependencySetId: "c".repeat(64),
  activationSequence: "1",
  referenceEpoch: "2",
  gateRevision: "0",
  sourceSnapshotId: "snapshot",
};

describe("registered deck identities", () => {
  it("carries language and other matching options through preview and apply", () => {
    const request = { mode: "update", versionId, options: { ...options, languages: ["en"] } };
    expect(registeredDeckRegistrationRequestSchema.safeParse(request).success).toBe(true);
    expect(
      registeredDeckRegistrationApplyRequestSchema.safeParse({ ...request, fingerprint: "a".repeat(64) }).success,
    ).toBe(true);
  });

  it("derives one reserved, deck-stable source namespace", () => {
    expect(registeredDeckSourceNamespace(deckId)).toBe(`deck-owned-${deckId}`);
    expect(isInternalCollectionNamespace(registeredDeckSourceNamespace(deckId))).toBe(true);
    expect(registeredDeckSourceNamespace(deckId)).toBe(registeredDeckSourceNamespace(deckId));
  });

  it("keeps the stored label UUID-derived and within the display-name bound", () => {
    expect(registeredDeckDisplayName(deckId)).toBe(`Registered deck ${deckId}`);
    expect(registeredDeckDisplayName(deckId)).not.toBe(registeredDeckDisplayName("other"));
    expect(registeredDeckDisplayName(deckId).length).toBeLessThanOrEqual(100);
  });

  it("carries the preview catalog review into apply and keeps it strict", () => {
    const request = { mode: "build" as const, versionId, options, fingerprint: "a".repeat(64) };
    expect(registeredDeckRegistrationApplyRequestSchema.parse(request).expectedCatalogReview).toBeUndefined();
    expect(
      registeredDeckRegistrationApplyRequestSchema.parse({ ...request, expectedCatalogReview: review })
        .expectedCatalogReview,
    ).toEqual(review);
    expect(() =>
      registeredDeckRegistrationApplyRequestSchema.parse({
        ...request,
        expectedCatalogReview: { ...review, extra: true },
      }),
    ).toThrow();
    const plan = registeredDeckRegistrationPlanSchema.parse({
      state: "planned",
      mode: "build",
      deckId,
      versionId,
      registration: null,
      sources: [],
      missing: [],
      requiredQuantity: 0,
      plannedQuantity: 0,
      ownedQuantity: 0,
      fingerprint: "a".repeat(64),
      catalogReview: review,
    });
    expect(plan.catalogReview).toEqual(review);
  });

  it("accepts a 500-character copy title and refuses 501", () => {
    const base = { mode: "new-deck" as const };
    expect(registeredDeckDisassembleRequestSchema.safeParse({ ...base, title: "x".repeat(500) }).success).toBe(true);
    expect(registeredDeckDisassembleRequestSchema.safeParse({ ...base, title: "x".repeat(501) }).success).toBe(false);
  });

  it("labels a reviewed source as a binder or a registered deck", () => {
    const base = {
      state: "planned" as const,
      mode: "build" as const,
      deckId,
      versionId,
      registration: null,
      missing: [],
      requiredQuantity: 0,
      plannedQuantity: 0,
      ownedQuantity: 0,
      fingerprint: "a".repeat(64),
    };
    const sourceId = "70000000-0000-4000-8000-000000000001";
    expect(() =>
      registeredDeckRegistrationPlanSchema.parse({
        ...base,
        sources: [{ collectionId: sourceId, displayName: "Binder A", lines: [] }],
      }),
    ).toThrow();
    expect(
      registeredDeckRegistrationPlanSchema.parse({
        ...base,
        sources: [{ collectionId: sourceId, displayName: "Deck One", kind: "registered-deck", lines: [] }],
      }).sources[0]!.kind,
    ).toBe("registered-deck");
  });
});
