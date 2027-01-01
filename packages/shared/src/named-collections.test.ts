import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  namedCollectionDeletionSchema,
  namedCollectionLotBulkRequestSchema,
  namedCollectionOverviewBreakdownQuerySchema,
  namedCollectionOverviewBreakdownSchema,
  namedCollectionRenameRequestSchema,
  namedCollectionRenameResponseSchema,
} from "./named-collections.js";

const COLLECTION_ID = "3F2A1B4C-5D6E-4F70-8A9B-0C1D2E3F4A5B";

describe("named collection rename contracts", () => {
  it("normalizes both labels and rejects unknown request fields", () => {
    const parsed = namedCollectionRenameRequestSchema.parse({
      displayName: "  Cafe\u0301 Cube  ",
      expectedDisplayName: "  Olde\u0301 Label  ",
    });
    expect(parsed.displayName).toBe("Caf\u00e9 Cube");
    expect(parsed.expectedDisplayName).toBe("Old\u00e9 Label");
    expect(() => namedCollectionRenameRequestSchema.parse({ displayName: "Next" })).toThrow();
    expect(() => namedCollectionRenameRequestSchema.parse({ expectedDisplayName: "Current" })).toThrow();
    expect(() =>
      namedCollectionRenameRequestSchema.parse({
        displayName: "Next",
        expectedDisplayName: "Current",
        collectionId: COLLECTION_ID,
      }),
    ).toThrow();
  });

  it("rejects blank, control-bearing and over-long labels on either field", () => {
    for (const displayName of ["", "   ", "\u0000", "Ada\u0007Lovelace", "a".repeat(101)]) {
      expect(() => namedCollectionRenameRequestSchema.parse({ displayName, expectedDisplayName: "Current" })).toThrow();
      expect(() =>
        namedCollectionRenameRequestSchema.parse({ displayName: "Next", expectedDisplayName: displayName }),
      ).toThrow();
    }
    expect(
      namedCollectionRenameRequestSchema.parse({ displayName: "a".repeat(100), expectedDisplayName: "b".repeat(100) })
        .displayName,
    ).toHaveLength(100);
  });

  it("accepts a 500-character registered deck title in deletion details and refuses 501", () => {
    const deck = { deckId: "10000000-0000-4000-8000-000000000001", copies: 1 };
    expect(
      namedCollectionDeletionSchema.safeParse({
        registeredDecks: [{ ...deck, title: "x".repeat(500) }],
        registeredCopies: 1,
        relocatedCopies: 0,
      }).success,
    ).toBe(true);
    expect(
      namedCollectionDeletionSchema.safeParse({
        registeredDecks: [{ ...deck, title: "x".repeat(501) }],
        registeredCopies: 1,
        relocatedCopies: 0,
      }).success,
    ).toBe(false);
  });

  it("canonicalizes the response UUID and rejects extra or malformed response fields", () => {
    const parsed = namedCollectionRenameResponseSchema.parse({
      collectionId: COLLECTION_ID,
      displayName: "  Renamed  ",
      accentColor: "#03a9f4",
      coverImage: null,
    });
    expect(parsed.collectionId).toBe(COLLECTION_ID.toLowerCase());
    expect(parsed.displayName).toBe("Renamed");
    expect(parsed.accentColor).toBe("#03A9F4");
    expect(() =>
      namedCollectionRenameResponseSchema.parse({
        collectionId: COLLECTION_ID,
        displayName: "Renamed",
        accentColor: null,
        coverImage: null,
        extra: true,
      }),
    ).toThrow();
    expect(() =>
      namedCollectionRenameResponseSchema.parse({ collectionId: "not-a-uuid", displayName: "Renamed" }),
    ).toThrow();
    expect(() =>
      namedCollectionRenameResponseSchema.parse({
        collectionId: COLLECTION_ID,
        displayName: "Renamed",
        accentColor: "#123456",
        coverImage: null,
      }),
    ).toThrow();
  });
});

describe("overview breakdown query", () => {
  it("accepts no query or one normalized binder id and rejects other fields", () => {
    expect(namedCollectionOverviewBreakdownQuerySchema.parse({})).toEqual({});
    expect(namedCollectionOverviewBreakdownQuerySchema.parse({ collectionId: COLLECTION_ID })).toEqual({
      collectionId: COLLECTION_ID.toLowerCase(),
    });
    expect(namedCollectionOverviewBreakdownQuerySchema.safeParse({ collectionId: "not-a-uuid" }).success).toBe(false);
    expect(namedCollectionOverviewBreakdownQuerySchema.safeParse({ limit: "1" }).success).toBe(false);
    expect(
      namedCollectionOverviewBreakdownQuerySchema.safeParse({ collectionId: COLLECTION_ID, extra: "1" }).success,
    ).toBe(false);
    expect(namedCollectionOverviewBreakdownSchema.safeParse({ state: "not-found" }).success).toBe(true);
  });
});

describe("bulk lot request", () => {
  it("accepts 20,000 distinct lots and enforces the selection bounds", () => {
    const expectedActiveSnapshotId = randomUUID();
    const lots = Array.from({ length: 20_001 }, () => ({ lotId: randomUUID(), quantity: 1, expectedActiveSnapshotId }));
    const valid = { action: "remove", lots: lots.slice(1) };
    expect(namedCollectionLotBulkRequestSchema.safeParse(valid).success).toBe(true);
    expect(namedCollectionLotBulkRequestSchema.safeParse({ ...valid, lots }).success).toBe(false);
    expect(namedCollectionLotBulkRequestSchema.safeParse({ ...valid, lots: [] }).success).toBe(false);
  });

  it("preserves a null price and distinguishes omitted fields and duplicate IDs", () => {
    const lot = { lotId: COLLECTION_ID, quantity: 1, expectedActiveSnapshotId: randomUUID() };
    const request = { action: "edit", lots: [lot], changes: { purchasePrice: null } };
    expect(namedCollectionLotBulkRequestSchema.parse(request)).toMatchObject({ changes: { purchasePrice: null } });
    expect(namedCollectionLotBulkRequestSchema.safeParse({ ...request, changes: {} }).success).toBe(false);
    expect(
      namedCollectionLotBulkRequestSchema.safeParse({
        ...request,
        lots: [lot, { ...lot, lotId: lot.lotId.toLowerCase() }],
      }).success,
    ).toBe(false);
  });
});
