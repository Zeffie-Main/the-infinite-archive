import { describe, expect, it } from "vitest";
import {
  deckEntrySchema,
  wishlistAddItemRequestSchema,
  wishlistCreateRequestSchema,
  wishlistDeckEntry,
  wishlistDocumentSchema,
  wishlistEditItemRequestSchema,
  wishlistItemSchema,
  wishlistUpdateRequestSchema,
} from "./index.js";

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const at = "2026-10-25T12:00:00.000Z";
const item = (input: Record<string, unknown> = {}) =>
  wishlistItemSchema.parse({
    itemId: id(1),
    oracleId: id(2),
    name: "Card 2",
    quantity: 1,
    printingId: null,
    finish: null,
    note: "",
    createdAt: at,
    updatedAt: at,
    ...input,
  });

describe("wishlist contracts", () => {
  it("keeps the quantity and note limits", () => {
    for (const quantity of [0, 10_001, 1.5])
      expect(wishlistItemSchema.safeParse({ ...item(), quantity }).success).toBe(false);
    expect(item({ quantity: 10_000, note: "x".repeat(500) }).quantity).toBe(10_000);
    expect(wishlistItemSchema.safeParse({ ...item(), note: "x".repeat(501) }).success).toBe(false);
  });

  it("caps one list at 20,000 entries", () => {
    const list = {
      wishlistId: id(9),
      name: "Wishlist",
      accentColor: null,
      coverImage: null,
      revision: 0,
      createdAt: at,
      updatedAt: null,
    };
    expect(wishlistDocumentSchema.safeParse({ ...list, items: Array(20_000).fill(item()) }).success).toBe(true);
    expect(wishlistDocumentSchema.safeParse({ ...list, items: Array(20_001).fill(item()) }).success).toBe(false);
  });

  it("trims a list name and refuses a blank, long or multi-line one", () => {
    expect(wishlistCreateRequestSchema.parse({ name: "  Trades " })).toMatchObject({
      name: "Trades",
      accentColor: null,
      coverImage: null,
    });
    for (const name of ["  ", "x".repeat(101), "a\nb"])
      expect(wishlistCreateRequestSchema.safeParse({ name }).success).toBe(false);
  });

  it("defaults an added card to any printing and finish and refuses an empty edit", () => {
    expect(wishlistAddItemRequestSchema.parse({ expectedRevision: 0, oracleId: id(2), quantity: 1 })).toMatchObject({
      printingId: null,
      finish: null,
    });
    expect(wishlistEditItemRequestSchema.safeParse({ expectedRevision: 0 }).success).toBe(false);
    expect(wishlistUpdateRequestSchema.safeParse({ expectedRevision: 0 }).success).toBe(false);
    expect(wishlistEditItemRequestSchema.safeParse({ expectedRevision: 0, printingId: null }).success).toBe(true);
  });

  it.each([
    [{}, { state: "unlocked" }],
    [{ finish: "foil" }, { state: "unlocked" }],
    [{ printingId: id(3) }, { state: "printing", printingId: id(3), finish: { state: "any" } }],
    [
      { printingId: id(3), finish: "foil" },
      { state: "printing", printingId: id(3), finish: { state: "exact", value: "foil" } },
    ],
  ])("reads %j as a deck row", (choice, printing) => {
    const entry = wishlistDeckEntry(item({ quantity: 3, ...choice }));
    expect(deckEntrySchema.parse(entry)).toEqual(entry);
    expect(entry).toMatchObject({ entryId: id(1), quantity: 3, printing });
  });
});
