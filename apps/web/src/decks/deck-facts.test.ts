import {
  deckEntryIdSchema,
  deckEntrySchema,
  printingIdSchema,
  type DeckEntry,
  type DeckPrintingOption,
} from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import {
  commanderEligible,
  deckFactsByEntry,
  indexDeckFacts,
  indexDeckPrintingFact,
  type DeckEntryFacts,
} from "./deck-facts.js";

const unknown = { state: "unknown", reason: "not-provided" } as const;
const printingId = printingIdSchema.parse("50000000-0000-4000-8000-000000000001");
const otherPrintingId = printingIdSchema.parse("50000000-0000-4000-8000-000000000009");
const printingOption: DeckPrintingOption = {
  printingId: otherPrintingId,
  canonicalName: "Card",
  setCode: "NEW",
  collectorNumber: "9",
  language: "en",
  finish: "foil",
  eligible: true,
  images: [{ faceIndex: 0, normalUri: { state: "known", value: "https://cards.example/9.jpg" } }],
};

function entry(
  entryId: string,
  oracleId: string,
  printing = printingId,
  finish: "nonfoil" | "foil" | "etched" = "nonfoil",
): DeckEntry {
  return deckEntrySchema.parse({
    entryId,
    name: "Card",
    board: "mainboard",
    quantity: 1,
    identity: { state: "known", oracleId },
    printing: { state: "printing", printingId: printing, finish: { state: "exact", value: finish } },
  });
}

function fact(entryId: string): DeckEntryFacts {
  return {
    entryId: deckEntryIdSchema.parse(entryId),
    manaValue: unknown,
    type: unknown,
    colors: unknown,
    rarity: unknown,
    set: unknown,
    manaCost: unknown,
    art: {
      state: "known",
      printingId,
      faceIndex: 0,
      setCode: "TST",
      collectorNumber: "1",
      rarity: unknown,
      previewKind: "assigned",
      smallImage: false,
    },
  };
}

const deckId = "10000000-0000-4000-8000-000000000001";
const original = entry("30000000-0000-4000-8000-000000000001", "40000000-0000-4000-8000-000000000001");
const reidentified = { ...original, entryId: deckEntryIdSchema.parse("30000000-0000-4000-8000-000000000101") };

describe("deck facts identity fallback", () => {
  it("reuses the same deck's previous facts when a version re-identifies an unchanged card", () => {
    const previous = indexDeckFacts(deckId, [original], [fact(original.entryId)]);
    expect(deckFactsByEntry(deckId, [reidentified], previous).get(reidentified.entryId)).toEqual(
      fact(original.entryId),
    );
  });

  it("leaves a newly added card without facts until its own response arrives", () => {
    const previous = indexDeckFacts(deckId, [original], [fact(original.entryId)]);
    const added = entry("30000000-0000-4000-8000-000000000002", "40000000-0000-4000-8000-000000000002");
    expect(deckFactsByEntry(deckId, [original, added], previous).has(added.entryId)).toBe(false);
  });

  it("never reuses another deck's facts", () => {
    const previous = indexDeckFacts(deckId, [original], [fact(original.entryId)]);
    expect(deckFactsByEntry("10000000-0000-4000-8000-000000000002", [reidentified], previous)).toHaveLength(0);
  });

  it("keeps a removed card's facts so Undo restores its art even when the removal's facts arrive last", () => {
    const other = entry("30000000-0000-4000-8000-000000000002", "40000000-0000-4000-8000-000000000002");
    const withCard = indexDeckFacts(deckId, [original, other], [fact(original.entryId), fact(other.entryId)]);
    const afterRemoval = indexDeckFacts(deckId, [other], [fact(other.entryId)], withCard);
    expect(deckFactsByEntry(deckId, [original, other], afterRemoval).get(original.entryId)).toEqual(
      fact(original.entryId),
    );
  });

  it("does not carry facts across a printing change on the same entry ID (saves keep IDs)", () => {
    const previous = indexDeckFacts(deckId, [original], [fact(original.entryId)]);
    const relocked = entry(
      original.entryId,
      "40000000-0000-4000-8000-000000000001",
      printingIdSchema.parse("50000000-0000-4000-8000-000000000009"),
    );
    expect(deckFactsByEntry(deckId, [relocked], previous).has(relocked.entryId)).toBe(false);
  });
});

describe("draft printing facts", () => {
  it("keeps a row's facts when a choice picks another printing and finish", () => {
    const previous = indexDeckFacts(deckId, [original], [fact(original.entryId)]);
    const relocked = entry(original.entryId, "40000000-0000-4000-8000-000000000001", otherPrintingId, "foil");
    // The new key is deliberately unknown until the draft indexes the chosen printing.
    expect(deckFactsByEntry(deckId, [relocked], previous).has(relocked.entryId)).toBe(false);
    const indexed = indexDeckPrintingFact(deckId, relocked, original, printingOption, previous);
    expect(deckFactsByEntry(deckId, [relocked], indexed).get(relocked.entryId)).toEqual({
      ...fact(original.entryId),
      set: { state: "known", value: "NEW" },
      art: {
        state: "known",
        printingId: otherPrintingId,
        faceIndex: 0,
        setCode: "NEW",
        collectorNumber: "9",
        rarity: unknown,
        previewKind: "assigned",
        smallImage: false,
      },
    });
  });

  it("leaves a changed key unknown when the entry has no current fact to build on", () => {
    const relocked = entry(original.entryId, "40000000-0000-4000-8000-000000000001", otherPrintingId, "foil");
    expect(indexDeckPrintingFact(deckId, relocked, original, printingOption, undefined)).toBeUndefined();
    expect(deckFactsByEntry(deckId, [relocked], undefined).has(relocked.entryId)).toBe(false);
  });
});

describe("commander menu eligibility", () => {
  it("offers Commander only for a source-backed eligible card", () => {
    expect(
      commanderEligible({ ...fact(original.entryId), commanderEligibility: { state: "known", value: true } }),
    ).toBe(true);
    expect(
      commanderEligible({ ...fact(original.entryId), commanderEligibility: { state: "known", value: false } }),
    ).toBe(false);
  });

  it("offers nothing when the facts are unknown or absent (D127)", () => {
    expect(
      commanderEligible({
        ...fact(original.entryId),
        commanderEligibility: { state: "unknown", reason: "not-in-source" },
      }),
    ).toBe(false);
    expect(commanderEligible(fact(original.entryId))).toBe(false);
    expect(commanderEligible(undefined)).toBe(false);
  });
});
