import { describe, expect, it } from "vitest";
import { deckCardNavigationEntries, defaultDeckPreviewEntry } from "./decks.js";
import { exactDeckArtPrintingIds, findDeckArtOption, resolvePresentationSelection } from "./decks/deck-artwork.js";
import { isDeckFileDrag, missingDeckFileReviewLines } from "./decks/deck-import.js";

describe("deck import review visibility", () => {
  const rows = [
    { lineNumber: 1, state: "matched" as const },
    { lineNumber: 18, state: "ambiguous" as const },
    { lineNumber: 42, state: "unresolved" as const },
    { lineNumber: 60, state: "invalid" as const },
  ];

  it("reports only lines that are ambiguous between real cards", () => {
    expect(missingDeckFileReviewLines(rows, {})).toEqual([18]);
    expect(missingDeckFileReviewLines(rows, { 18: { state: "known" } })).toEqual([]);
  });

  it("does not treat unmatched, matched or invalid rows as review choices", () => {
    expect(missingDeckFileReviewLines(rows, { 18: { state: "known" } })).toEqual([]);
    expect(missingDeckFileReviewLines([{ lineNumber: 42, state: "unresolved" }], {})).toEqual([]);
    expect(missingDeckFileReviewLines([{ lineNumber: 60, state: "invalid" }], {})).toEqual([]);
  });

  it("accepts only a drag that carries files, not an image or the app's own card drag", () => {
    expect(isDeckFileDrag(["Files"])).toBe(true);
    expect(isDeckFileDrag(["text/uri-list"])).toBe(false);
    expect(isDeckFileDrag(["Files", "text/uri-list"])).toBe(false);
    expect(isDeckFileDrag(["Files", "application/x-infinite-archive-deck-entry"])).toBe(false);
    expect(isDeckFileDrag(["Files", "application/x-infinite-archive-catalog-card"])).toBe(false);
  });
});

describe("deck presentation identity", () => {
  it("uses the first seen card until a commander is set, then prefers the commander", () => {
    const entry = (entryId: string, board: "commander" | "mainboard") =>
      ({ entryId, board }) as unknown as Parameters<typeof defaultDeckPreviewEntry>[0][number];
    const firstCard = entry("first-card", "mainboard");
    const commander = entry("commander", "commander");

    expect(defaultDeckPreviewEntry([firstCard])).toBe(firstCard);
    expect(defaultDeckPreviewEntry([firstCard, commander])).toBe(commander);
    expect(defaultDeckPreviewEntry([])).toBeUndefined();
  });

  it("resolves the saved artwork by printing and face, not face alone", () => {
    const options = [
      { printingId: "first-printing", faceIndex: -1, setCode: "first" },
      { printingId: "selected-printing", faceIndex: -1, setCode: "selected" },
    ] as Parameters<typeof findDeckArtOption>[0];
    expect(findDeckArtOption(options, { printingId: "selected-printing", faceIndex: -1 })?.setCode).toBe("selected");
  });

  it("offers deck art only from exact printings present in the deck version", () => {
    const document = {
      version: {
        entries: [
          { printing: { state: "printing", printingId: "exact-a" } },
          { printing: { state: "unlocked" } },
          { printing: { state: "printing", printingId: "exact-a" } },
          { printing: { state: "printing", printingId: "exact-b" } },
        ],
      },
    } as unknown as Parameters<typeof exactDeckArtPrintingIds>[0];
    expect(exactDeckArtPrintingIds(document)).toEqual(["exact-a", "exact-b"]);
  });

  it("orders deck preview navigation by board then the same alphabetical entry order as the page", () => {
    const entry = (entryId: string, board: "commander" | "mainboard", name: string, finish?: "nonfoil" | "foil") => ({
      entryId,
      board,
      name,
      quantity: 1,
      identity: { state: "known" as const, oracleId: `${entryId}-oracle` },
      printing: {
        state: "printing" as const,
        printingId: `${entryId}-printing`,
        finish: finish
          ? { state: "exact" as const, value: finish }
          : { state: "unknown" as const, reason: "not-provided" as const },
      },
    });
    const document = {
      version: {
        entries: [
          entry("z", "mainboard", "Zed", "foil"),
          entry("b", "mainboard", "Alpha", "nonfoil"),
          entry("a", "commander", "Commander"),
        ],
      },
    } as unknown as Parameters<typeof deckCardNavigationEntries>[0];
    expect(deckCardNavigationEntries(document).map((item) => ({ entryId: item.entryId, finish: item.finish }))).toEqual(
      [
        { entryId: "a", finish: undefined },
        { entryId: "b", finish: "nonfoil" },
        { entryId: "z", finish: "foil" },
      ],
    );
  });
});

describe("deck presentation artwork selection", () => {
  const option = (printingId: string, faceIndex = 0) => ({
    printingId,
    faceIndex,
    canonicalName: "Card",
    setCode: "tst",
    collectorNumber: "1",
    language: "en",
  });

  it("prefers server artwork over the legacy local-storage value", () => {
    const options = [option("server-printing"), option("legacy-printing")];
    const selected = resolvePresentationSelection(
      options,
      { printingId: "server-printing", faceIndex: 0 },
      { printingId: "legacy-printing", faceIndex: 0 },
    );
    expect(selected?.printingId).toBe("server-printing");
  });

  it("falls back to legacy when the server has no saved artwork", () => {
    const options = [option("legacy-printing"), option("other")];
    const selected = resolvePresentationSelection(options, null, { printingId: "legacy-printing", faceIndex: 0 });
    expect(selected?.printingId).toBe("legacy-printing");
  });

  it("falls back to the first in-deck face when neither server nor legacy matches", () => {
    const options = [option("first"), option("second")];
    expect(resolvePresentationSelection(options, { printingId: "absent", faceIndex: 0 }, null)?.printingId).toBe(
      "first",
    );
    expect(resolvePresentationSelection(options, null, { printingId: "absent", faceIndex: 0 })?.printingId).toBe(
      "first",
    );
    expect(resolvePresentationSelection(options, null, null)?.printingId).toBe("first");
    expect(resolvePresentationSelection([], null, null)).toBeNull();
  });
});
