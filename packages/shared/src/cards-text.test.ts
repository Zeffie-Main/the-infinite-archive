import { describe, expect, it } from "vitest";
import {
  cardTextFactSchema,
  cardVersionFactsSchema,
  cardVersionLabels,
  normalizeCatalogName,
  paperRefusal,
  printingFaceFactSchema,
  printingSchema,
  printingTextFaceSchema,
} from "./cards.js";

describe("catalog name folding", () => {
  it("folds accents, case, and punctuation to one searchable form", () => {
    expect(normalizeCatalogName("Sméagol, Helpful Guide")).toBe("smeagol helpful guide");
  });
});

describe("card text facts", () => {
  it("accepts known empty and multiline values without collapsing whitespace", () => {
    expect(cardTextFactSchema.safeParse({ state: "known", value: "" }).success).toBe(true);
    expect(cardTextFactSchema.safeParse({ state: "known", value: "line one\nline two" }).success).toBe(true);
  });

  it("rejects malformed states, reasons, and overlong values", () => {
    expect(cardTextFactSchema.safeParse({ state: "maybe", value: "" }).success).toBe(false);
    expect(cardTextFactSchema.safeParse({ state: "unknown", reason: "nope" }).success).toBe(false);
    expect(cardTextFactSchema.safeParse({ state: "known", value: "x".repeat(20_001) }).success).toBe(false);
    expect(cardTextFactSchema.safeParse({ state: "known" }).success).toBe(false);
    expect(cardTextFactSchema.safeParse({ state: "known", value: "", extra: true }).success).toBe(false);
  });

  it("accepts each supported unknown reason", () => {
    for (const reason of ["not-in-source", "not-applicable", "unresolved"] as const) {
      expect(cardTextFactSchema.safeParse({ state: "unknown", reason }).success).toBe(true);
    }
  });
});

describe("printing face facts", () => {
  it("rejects out-of-range, duplicate, and malformed face indexes", () => {
    const face = { printedText: { state: "known", value: "" }, flavorText: { state: "known", value: "" } };
    expect(printingFaceFactSchema.safeParse({ faceIndex: -1, ...face }).success).toBe(false);
    expect(printingFaceFactSchema.safeParse({ faceIndex: 21, ...face }).success).toBe(false);
    expect(printingFaceFactSchema.safeParse({ faceIndex: 0 }).success).toBe(false);
  });

  it("rejects duplicate text-face indexes within a printing", () => {
    const face = (faceIndex: number) => ({
      faceIndex,
      printedText: { state: "known", value: "" },
      flavorText: { state: "known", value: "" },
    });
    const base = {
      schemaVersion: 1,
      printingId: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b",
      oracleId: { state: "known", value: "9f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b" },
      name: "Card",
      setCode: "tst",
      setName: "Test",
      collectorNumber: "1",
      language: "en",
      releasedAt: { state: "known", value: "2026-01-01" },
      rarity: { state: "known", value: "common" },
      finishes: ["nonfoil"],
      games: ["paper"],
      images: [
        {
          faceIndex: -1,
          status: "highres_scan",
          smallUri: { state: "known", value: "https://example.com/s.png" },
          normalUri: { state: "known", value: "https://example.com/n.png" },
        },
      ],
      prices: [],
      source: {
        schemaVersion: 1,
        snapshotId: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b",
        provider: "scryfall",
        feed: "all_cards",
        providerUpdatedAt: { state: "known", value: "2026-01-01T00:00:00.000Z" },
        retrievedAt: "2026-01-01T00:00:00.000Z",
        contentSha256: "a".repeat(64),
        sourceSchema: "v7",
      },
    };
    expect(printingSchema.safeParse({ ...base, textFaces: [face(0), face(0)] }).success).toBe(false);
    expect(printingSchema.safeParse({ ...base, textFaces: [face(0), face(1)] }).success).toBe(true);
    expect(printingSchema.safeParse({ ...base, textFaces: [] }).success).toBe(false);
  });
});

describe("printing browser text-face projection", () => {
  it("accepts a full text face with separate provenance and rejects unknown keys", () => {
    const face = {
      faceIndex: 0,
      oracleText: { state: "known", value: "Oracle text" },
      printedText: { state: "known", value: "" },
      flavorText: { state: "known", value: "Flavor" },
      oracleSource: { state: "known", value: "8f6b6b8c-4f6b-4f6b-8f6b-4f6b8f6b8f6b" },
      printingSource: { state: "unknown", reason: "not-in-source" },
    };
    expect(printingTextFaceSchema.safeParse(face).success).toBe(true);
    expect(printingTextFaceSchema.safeParse({ ...face, extra: true }).success).toBe(false);
    expect(
      printingTextFaceSchema.safeParse({ ...face, oracleText: { state: "unknown", reason: "nope" } }).success,
    ).toBe(false);
  });
});

describe("card version facts", () => {
  it("reads absent or unrecognized facts as unknown, never as paper", () => {
    const unknown = { platforms: [], versionKind: "unknown" };
    expect(cardVersionFactsSchema.parse({})).toEqual(unknown);
    expect(cardVersionFactsSchema.parse({ platforms: ["astral"], versionKind: "sticker" })).toEqual(unknown);
  });

  it("labels digital and rebalanced versions only", () => {
    expect(cardVersionLabels({ platforms: ["arena", "mtgo"], versionKind: "digital-only" })).toEqual(["Arena", "MTGO"]);
    expect(cardVersionLabels({ platforms: ["arena"], versionKind: "rebalanced" })).toEqual(["Arena", "Rebalanced"]);
    expect(cardVersionLabels({ platforms: ["paper", "arena"], versionKind: "paper" })).toEqual([]);
    expect(cardVersionLabels({ platforms: ["arena"], versionKind: "unknown" })).toEqual([]);
    expect(cardVersionLabels({})).toEqual([]);
  });

  it("refuses paper use with the place the card exists, and never for a paper card", () => {
    expect(paperRefusal({ platforms: ["paper", "arena"], versionKind: "paper" })).toBeUndefined();
    expect(paperRefusal({ platforms: ["arena"], versionKind: "digital-only" })).toBe(
      "This card is only on Arena, so it can't go in a paper deck or wishlist.",
    );
    expect(paperRefusal({ platforms: ["arena", "mtgo"], versionKind: "digital-only" }, "printing")).toBe(
      "This printing is only on Arena and MTGO, so it can't go in a paper deck or wishlist.",
    );
    expect(paperRefusal({ platforms: [], versionKind: "unknown" })).toBe(
      "No paper version of this card is known, so it can't go in a paper deck or wishlist.",
    );
  });
});
