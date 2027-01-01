import { describe, expect, it } from "vitest";
import {
  appendPrintingVariants,
  findLanguagePrintingSelection,
  groupExactPrinting,
  groupPrintingLanguages,
  groupPrintingVariants,
  preferredFinish,
  requestedOrPreferredFinish,
} from "./printing-groups.js";

describe("printing display groups", () => {
  it("combines finishes for one exact printing and orders its selectors", () => {
    const groups = groupPrintingVariants([
      { printingId: "printing-a", finish: "etched" as const },
      { printingId: "printing-b", finish: "foil" as const },
      { printingId: "printing-a", finish: "nonfoil" as const },
      { printingId: "printing-a", finish: "foil" as const },
    ]);

    expect(groups).toEqual([
      {
        printingId: "printing-a",
        variants: [
          { printingId: "printing-a", finish: "nonfoil" },
          { printingId: "printing-a", finish: "foil" },
          { printingId: "printing-a", finish: "etched" },
        ],
      },
      {
        printingId: "printing-b",
        variants: [{ printingId: "printing-b", finish: "foil" }],
      },
    ]);
  });

  it("does not combine distinct printing identities", () => {
    const groups = groupPrintingVariants([
      { printingId: "english-printing", finish: "nonfoil" as const },
      { printingId: "japanese-printing", finish: "nonfoil" as const },
    ]);

    expect(groups).toHaveLength(2);
  });

  it("keeps an exact foreign printing isolated without requiring an English sibling", () => {
    const groups = groupExactPrinting(
      [
        { printingId: "english", finish: "nonfoil" as const, language: "en" },
        { printingId: "japanese", finish: "nonfoil" as const, language: "ja" },
        { printingId: "japanese", finish: "foil" as const, language: "ja" },
      ],
      "japanese",
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.printingId).toBe("japanese");
    expect(groups[0]?.languagePrintings).toHaveLength(1);
    expect(groups[0]?.variants.map((variant) => variant.finish)).toEqual(["nonfoil", "foil"]);
  });

  it("prefers Regular for each newly opened printing, then uses finish order", () => {
    expect(preferredFinish([{ finish: "foil" as const }, { finish: "nonfoil" as const }])).toBe("nonfoil");
    expect(preferredFinish([{ finish: "etched" as const }, { finish: "foil" as const }])).toBe("foil");
  });

  it("honors an exact deck-row finish and safely falls back when unavailable", () => {
    const variants = [{ finish: "nonfoil" as const }, { finish: "foil" as const }];
    expect(requestedOrPreferredFinish(variants, "foil")).toBe("foil");
    expect(requestedOrPreferredFinish(variants, "etched")).toBe("nonfoil");
    expect(requestedOrPreferredFinish(variants)).toBe("nonfoil");
  });

  it("appends progressive set pages without duplicating a printing finish", () => {
    expect(
      appendPrintingVariants(
        [
          { printingId: "printing-a", finish: "nonfoil" as const, price: "old" },
          { printingId: "printing-a", finish: "foil" as const, price: "foil" },
        ],
        [
          { printingId: "printing-a", finish: "nonfoil" as const, price: "new" },
          { printingId: "printing-b", finish: "nonfoil" as const, price: "second" },
        ],
      ),
    ).toEqual([
      { printingId: "printing-a", finish: "nonfoil", price: "new" },
      { printingId: "printing-a", finish: "foil", price: "foil" },
      { printingId: "printing-b", finish: "nonfoil", price: "second" },
    ]);
  });

  it("shows English by default and retains exact alternate-language printings for expanded view", () => {
    const groups = groupPrintingLanguages([
      {
        printingId: "english",
        finish: "nonfoil" as const,
        setCode: "tst",
        collectorNumber: "7",
        canonicalName: "Fixture",
        language: "en",
      },
      {
        printingId: "japanese",
        finish: "foil" as const,
        setCode: "tst",
        collectorNumber: "7",
        canonicalName: "Fixture",
        language: "ja",
      },
      {
        printingId: "foreign-only",
        finish: "nonfoil" as const,
        setCode: "tst",
        collectorNumber: "8",
        canonicalName: "Other",
        language: "fr",
      },
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.printingId).toBe("english");
    expect(groups[0]?.languagePrintings.map((printing) => printing.printingId)).toEqual(["english", "japanese"]);
    expect(findLanguagePrintingSelection(groups, "japanese")).toMatchObject({
      printingIndex: 0,
      languagePrinting: { printingId: "japanese" },
    });
  });
});
