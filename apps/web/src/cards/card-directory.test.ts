import { describe, expect, it } from "vitest";
import { cardDirectoryItemForPrinting } from "./card-directory.js";
import type { Printing, Variant } from "../shared/types.js";

function printing(overrides: Partial<Variant> = {}): Printing {
  const variant: Variant = {
    printingId: "printing-1",
    canonicalName: "Fixture Card",
    printedName: "Fixture Card",
    setCode: "tst",
    setName: "Test Set",
    collectorNumber: "7",
    language: "en",
    releasedAt: { state: "known", value: "2020-01-01" },
    rarity: { state: "known", value: "rare" },
    games: ["paper"],
    finish: "nonfoil",
    eligible: true,
    exclusionReasons: [],
    observations: [],
    images: [],
    textFaces: [],
    comparisonPrice: { state: "missing" },
    isResolvedPrinting: false,
    ...overrides,
  };
  return {
    printingId: variant.printingId,
    variants: [variant],
    languagePrintings: [{ printingId: variant.printingId, variants: [variant] }],
  };
}

const images: Variant["images"] = [
  {
    faceIndex: 0,
    status: "missing",
    smallUri: { state: "unknown", reason: "no-image" },
    normalUri: { state: "unknown", reason: "no-image" },
    provider: "fixture",
    sourceSnapshotId: "snapshot",
  },
  {
    faceIndex: 1,
    status: "lowres",
    smallUri: { state: "known", value: "https://example.test/small.jpg" },
    normalUri: { state: "unknown", reason: "no-image" },
    provider: "fixture",
    sourceSnapshotId: "snapshot",
  },
];

describe("set printing tile", () => {
  it("maps the printed identity, first known small image, rarity, and set detail", () => {
    const tile = cardDirectoryItemForPrinting(printing({ images }))!;
    expect(tile.card).toMatchObject({
      canonicalName: "Fixture Card",
      oracleId: "Fixture Card",
      printingId: "printing-1",
      imageUri: "https://example.test/small.jpg",
      imageFace: 1,
      imageSize: "small",
      setCode: "tst",
      rarity: "rare",
    });
    expect(tile.detail).toBe("TST #7");
  });

  it("keeps the placeholder state and names a non-English language", () => {
    const tile = cardDirectoryItemForPrinting(
      printing({ language: "ja", rarity: { state: "unknown", reason: "not-in-source" } }),
    )!;
    expect(tile.card.imageUri).toBeUndefined();
    expect(tile.card.rarity).toBeUndefined();
    expect(tile.detail).toBe("TST #7 · Japanese");
  });
});
