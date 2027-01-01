import { describe, expect, it } from "vitest";
import {
  deckArtNoMatchMessage,
  filterDeckArtOptions,
  isDeckArtOptionSelected,
  type ArtOption,
} from "./decks/deck-artwork.js";

// Synthetic eligible choices only: two exact printings of one displayed card name
// (a language pair) plus two single-printing names, mirroring the D079 set that
// the chooser receives from the active deck version.
const tongueEnglish: ArtOption = {
  printingId: "30000000-0000-4000-8000-000000000012",
  // Single-faced printing: the root image record is face -1 (D078).
  faceIndex: -1,
  canonicalName: "Fixture Tongue",
  setCode: "tng",
  collectorNumber: "T01",
  language: "en",
};
const tongueJapanese: ArtOption = {
  ...tongueEnglish,
  printingId: "30000000-0000-4000-8000-000000000013",
  language: "ja",
};
const artOne: ArtOption = {
  ...tongueEnglish,
  printingId: "30000000-0000-4000-8000-000000000001",
  canonicalName: "Fixture Art 01",
  setCode: "art",
  collectorNumber: "A01",
};
const artTwo: ArtOption = {
  ...artOne,
  printingId: "30000000-0000-4000-8000-000000000002",
  canonicalName: "Fixture Art 02",
  collectorNumber: "A02",
};
const smeagol: ArtOption = {
  ...artOne,
  printingId: "30000000-0000-4000-8000-000000000014",
  canonicalName: "Sméagol, Helpful Guide",
  collectorNumber: "S01",
};
const eligible = [artOne, artTwo, tongueEnglish, tongueJapanese];

describe("deck artwork chooser name filtering", () => {
  it("shows every eligible choice for a blank or whitespace-only query", () => {
    expect(filterDeckArtOptions(eligible, "")).toEqual(eligible);
    expect(filterDeckArtOptions(eligible, "   ")).toEqual(eligible);
  });

  it("filters by partial, case-insensitive, and trimmed card name", () => {
    expect(filterDeckArtOptions(eligible, "art 02")).toEqual([artTwo]);
    expect(filterDeckArtOptions(eligible, "ART 01")).toEqual([artOne]);
    expect(filterDeckArtOptions(eligible, "  FiXtUrE tOnGuE  ")).toEqual([tongueEnglish, tongueJapanese]);
  });

  it("ignores accents in the query and in the card name", () => {
    const options = [...eligible, smeagol];
    expect(filterDeckArtOptions(options, "smeagol")).toEqual([smeagol]);
    expect(filterDeckArtOptions(options, "Sméagol")).toEqual([smeagol]);
    expect(filterDeckArtOptions(options, "gollum")).toEqual([]);
  });

  it("keeps every exact printing of one matching name visible and distinct", () => {
    const matched = filterDeckArtOptions(eligible, "tongue");
    expect(matched).toHaveLength(2);
    // Same displayed name, different exact {printingId, faceIndex} identity.
    expect(matched.map((option) => `${option.printingId}:${option.faceIndex}`)).toEqual([
      "30000000-0000-4000-8000-000000000012:-1",
      "30000000-0000-4000-8000-000000000013:-1",
    ]);
    expect(new Set(matched.map((option) => option.printingId)).size).toBe(2);
  });

  it("is a pure filter that never adds, drops, or reorders the eligible set", () => {
    // A substring of every eligible name returns exactly the same objects, in order.
    expect(filterDeckArtOptions(eligible, "fixture")).toEqual(eligible);
    // A name that exists only in the catalog but not in this deck matches nothing.
    expect(filterDeckArtOptions(eligible, "Fixture Extra")).toEqual([]);
    // The source array is untouched.
    expect(eligible).toHaveLength(4);
  });

  it("reports no match truthfully without claiming a catalog card does not exist", () => {
    const message = deckArtNoMatchMessage("  Not A Deck Card  ");
    expect(message).toBe(
      "The card “Not A Deck Card” is not present in this deck. Enter the name of a card in this deck, or clear the search to choose from the existing printings.",
    );
    expect(message).toContain("is not present in this deck");
    expect(message).not.toMatch(/catalog|database|does not exist/i);
  });

  it("treats the pending choice as text so a hostile query stays inert", () => {
    const message = deckArtNoMatchMessage('<img src=x onerror="alert(1)">');
    expect(message).toContain('<img src=x onerror="alert(1)">');
    expect(message.startsWith("The card “")).toBe(true);
  });
});

describe("deck artwork pending selection identity", () => {
  it("matches only the exact printing and face, never the displayed name", () => {
    expect(isDeckArtOptionSelected(tongueJapanese, tongueJapanese)).toBe(true);
    // Same name and set, different printing UUID: not the same choice.
    expect(isDeckArtOptionSelected(tongueEnglish, tongueJapanese)).toBe(false);
    // Same printing UUID, different face index: not the same choice.
    expect(isDeckArtOptionSelected({ ...tongueJapanese, faceIndex: 1 }, tongueJapanese)).toBe(false);
    expect(isDeckArtOptionSelected(artOne, null)).toBe(false);
  });
});
