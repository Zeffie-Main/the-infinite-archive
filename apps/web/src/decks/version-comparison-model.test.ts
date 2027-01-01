import type { DeckEntryCatalogFactsResponse, DeckEntryQuantityChange } from "@mtg-tool/shared";
import {
  deckEntryCatalogFactsResponseSchema,
  deckEntryIdSchema,
  oracleIdSchema,
  printingIdSchema,
} from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { indexComparisonFacts, requirementChangeLabel, requirementPrintingLabel } from "./version-comparison-model.js";

const row: DeckEntryQuantityChange = {
  key: "authored",
  name: "A saved label",
  beforeEntryId: deckEntryIdSchema.parse("30000000-0000-4000-8000-000000000001"),
  afterEntryId: deckEntryIdSchema.parse("30000000-0000-4000-8000-000000000002"),
  board: "mainboard",
  identity: { state: "known", oracleId: oracleIdSchema.parse("40000000-0000-4000-8000-000000000001") },
  printing: {
    state: "printing",
    printingId: printingIdSchema.parse("50000000-0000-4000-8000-000000000001"),
    finish: { state: "exact", value: "foil" },
  },
  beforeQuantity: 1,
  afterQuantity: 2,
};
const facts = (
  kind: "assigned" | "illustrative",
  printingId = "50000000-0000-4000-8000-000000000001",
): DeckEntryCatalogFactsResponse =>
  deckEntryCatalogFactsResponseSchema.parse({
    versionId: "20000000-0000-4000-8000-000000000002",
    priceSummary: { state: "unavailable", currency: "USD", pricedQuantity: 0, totalQuantity: 2 },
    facts: [
      {
        entryId: row.afterEntryId!,
        manaValue: { state: "unknown", reason: "not-in-source" },
        type: { state: "unknown", reason: "not-in-source" },
        colors: { state: "unknown", reason: "not-in-source" },
        rarity: { state: "unknown", reason: "not-in-source" },
        set: { state: "unknown", reason: "not-in-source" },
        manaCost: { state: "unknown", reason: "not-in-source" },
        art: {
          state: "known",
          printingId,
          faceIndex: 0,
          setCode: "abc",
          collectorNumber: "12",
          previewKind: kind,
          smallImage: true,
          rarity: { state: "unknown", reason: "not-in-source" },
        },
      },
    ],
  });
describe("saved requirement presentation", () => {
  it("uses only an assigned fact matching the exact saved printing", () => {
    expect(requirementPrintingLabel(row, undefined, indexComparisonFacts(facts("assigned")))).toBe("ABC · #12 · Foil");
    for (const value of [facts("illustrative"), facts("assigned", "50000000-0000-4000-8000-000000000002")])
      expect(requirementPrintingLabel(row, undefined, indexComparisonFacts(value))).toBe(
        "Exact printing details unavailable · Foil",
      );
  });
  it("keeps unlocked, any finish and missing facts explicit without modifying rows", () => {
    const original = structuredClone(row);
    expect(
      requirementPrintingLabel(
        { ...row, printing: { state: "unlocked" } },
        undefined,
        indexComparisonFacts(facts("assigned")),
      ),
    ).toBe("Printing not specified");
    expect(
      requirementPrintingLabel({
        ...row,
        printing: {
          state: "printing",
          printingId: printingIdSchema.parse("50000000-0000-4000-8000-000000000001"),
          finish: { state: "any" },
        },
      }),
    ).toBe("Exact printing details unavailable · Any finish");
    expect(requirementPrintingLabel(row)).toContain("unavailable");
    expect(row).toEqual(original);
  });
  it("labels directed changes, including reverse quantities", () => {
    expect(requirementChangeLabel({ ...row, beforeQuantity: 0 })).toBe("Added");
    expect(requirementChangeLabel({ ...row, afterQuantity: 0 })).toBe("Removed");
    expect(requirementChangeLabel({ ...row, beforeQuantity: 5, afterQuantity: 2 })).toBe("Quantity changed");
  });
});
