import { registeredDeckRegistrationPlanSchema } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { registrationApplyPayload, registrationOptions, registrationReviewGroups } from "./copy-registration.js";

const deckId = "10000000-0000-4000-8000-000000000001";
const versionId = "20000000-0000-4000-8000-000000000001";
const entryId = "30000000-0000-4000-8000-000000000001";
const missingEntryId = "30000000-0000-4000-8000-000000000002";
const binderId = "70000000-0000-4000-8000-000000000001";
const lotId = "90000000-0000-4000-8000-000000000001";

const plan = registeredDeckRegistrationPlanSchema.parse({
  state: "planned",
  mode: "build",
  deckId,
  versionId,
  registration: null,
  sources: [
    {
      collectionId: binderId,
      displayName: "Binder A",
      kind: "binder",
      lines: [
        {
          entryId,
          name: "Owned Card",
          lotId,
          quantity: 2,
          setCode: "tst",
          collectorNumber: "1",
          finish: "nonfoil",
          language: "en",
        },
      ],
    },
  ],
  missing: [{ entryId: missingEntryId, name: "Missing Card", quantity: 1 }],
  requiredQuantity: 3,
  plannedQuantity: 2,
  ownedQuantity: 0,
  fingerprint: "a".repeat(64),
});

describe("copy registration review", () => {
  it("shows unowned cards as Missing and never as new copies", () => {
    const groups = registrationReviewGroups(plan);
    expect(groups[0]).toMatchObject({ kind: "missing", title: "Missing" });
    expect(groups[0]!.lines).toEqual([
      expect.objectContaining({ name: "Missing Card", quantity: 1, detail: "Not confirmed in your collection" }),
    ]);
    expect(groups[0]!.note).toContain("not added");
    expect(groups.map((group) => group.kind)).not.toContain("new");
    expect(groups[1]).toMatchObject({ kind: "source", title: "Binder A", badge: "Binder" });
    expect(groups[1]!.lines[0]).toMatchObject({ name: "Owned Card", quantity: 2 });
  });

  it("searches binders only and uses the relaxed printing comparison", () => {
    const options = registrationOptions(["b", "a"]);
    expect(options).toMatchObject({
      collectionIds: ["a", "b"],
      lookInOtherDecks: false,
      useSpecifiedVersions: false,
      allowProxies: false,
      includeBasicLands: true,
    });
  });

  it("names a registered source deck and says its copies are taken", () => {
    const reviewed = registeredDeckRegistrationPlanSchema.parse({
      ...plan,
      sources: [{ ...plan.sources[0], kind: "registered-deck", displayName: "Deck One" }],
    });
    const group = registrationReviewGroups(reviewed).find((item) => item.kind === "source")!;
    expect(group).toMatchObject({ title: "Deck One", badge: "Deck" });
    expect(group.note).toContain("taken from this deck");
  });

  it("carries the reviewed look-other-decks and language options into apply", () => {
    const options = { ...registrationOptions([binderId]), lookInOtherDecks: true, languages: ["en", "ja"] };
    expect(registrationApplyPayload(plan, options)).toMatchObject({
      mode: "build",
      versionId,
      fingerprint: plan.fingerprint,
      options: { lookInOtherDecks: true, languages: ["en", "ja"] },
    });
  });

  it("sends the reviewed catalog binding with apply, never the apply request itself", () => {
    const catalogReview = {
      version: 1 as const,
      storeId: "store",
      generationId: "generation",
      dependencySetId: "c".repeat(64),
      activationSequence: "1",
      referenceEpoch: "2",
      gateRevision: "0",
      sourceSnapshotId: "snapshot",
    };
    const reviewed = registeredDeckRegistrationPlanSchema.parse({ ...plan, catalogReview });
    expect(registrationApplyPayload(reviewed, registrationOptions([binderId]))).toMatchObject({
      mode: "build",
      versionId,
      fingerprint: plan.fingerprint,
      expectedCatalogReview: catalogReview,
    });
    expect(registrationApplyPayload(plan, registrationOptions([binderId]))).not.toHaveProperty("expectedCatalogReview");
  });
});
