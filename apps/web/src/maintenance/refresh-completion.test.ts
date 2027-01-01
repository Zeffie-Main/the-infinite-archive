import {
  type CommanderDeckValidationIssue,
  type CommanderDeckValidationState,
  type DeckValidationSnapshotCard,
  deckValidationSnapshotResponseSchema,
  type DeckValidationSnapshotEntry,
  type DeckValidationSnapshotResponse,
} from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { deckValidationChangeNotice } from "./refresh-completion.js";

const deckA = "30000000-0000-4000-8000-000000000001";
const deckB = "30000000-0000-4000-8000-000000000002";
const versionA = "40000000-0000-4000-8000-000000000001";
const versionB = "40000000-0000-4000-8000-000000000002";
const spell = "20000000-0000-4000-8000-000000000001" as DeckValidationSnapshotCard["oracleId"];
const otherSpell = "20000000-0000-4000-8000-000000000002" as DeckValidationSnapshotCard["oracleId"];

function result(state: CommanderDeckValidationState, issues: CommanderDeckValidationIssue[] = []) {
  return {
    schemaVersion: 1 as const,
    state,
    format: "commander-paper-multiplayer" as const,
    playableQuantity: 100,
    requiredPlayableQuantity: 100 as const,
    issues,
  };
}

function checked(
  deckId: string,
  deckVersionId: string,
  title: string,
  options: {
    state?: CommanderDeckValidationState;
    issues?: CommanderDeckValidationIssue[];
    cards?: DeckValidationSnapshotCard[];
  } = {},
): DeckValidationSnapshotEntry {
  return {
    deckId,
    deckVersionId,
    deckRevision: 1,
    title,
    check: {
      state: "checked",
      validation: result(options.state ?? "valid", options.issues),
      cards: options.cards ?? [],
    },
  } as DeckValidationSnapshotEntry;
}

function unknown(deckId: string, deckVersionId: string, title: string): DeckValidationSnapshotEntry {
  return {
    deckId,
    deckVersionId,
    deckRevision: 1,
    title,
    check: { state: "unknown", detail: "Card facts are unavailable." },
  } as DeckValidationSnapshotEntry;
}

function snapshot(decks: DeckValidationSnapshotEntry[]): DeckValidationSnapshotResponse {
  return deckValidationSnapshotResponseSchema.parse({ decks });
}

const bannedSpell = (oracleId = spell, name = "Fixture Spell"): DeckValidationSnapshotCard => ({
  oracleId,
  name,
  status: "banned",
});

describe("saved-deck change notice after a manual update", () => {
  it("names the deck and the card a new ban touched", () => {
    const before = snapshot([checked(deckA, versionA, "Deck A")]);
    const after = snapshot([checked(deckA, versionA, "Deck A", { cards: [bannedSpell()] })]);

    expect(deckValidationChangeNotice(before, after, "catalog")).toBe(
      "Catalog refresh changed 1 saved deck. Deck A: Fixture Spell is newly banned.",
    );
  });

  it("names no deck when the update changed nothing", () => {
    const before = snapshot([
      checked(deckA, versionA, "Deck A"),
      checked(deckB, versionB, "Deck B", { cards: [bannedSpell(otherSpell, "Other Spell")] }),
    ]);
    const after = snapshot([
      checked(deckA, versionA, "Deck A"),
      checked(deckB, versionB, "Deck B", { cards: [bannedSpell(otherSpell, "Other Spell")] }),
    ]);

    expect(deckValidationChangeNotice(before, after, "catalog")).toBeNull();
  });

  it("lists only the affected deck and counts the rest out", () => {
    const before = snapshot([
      checked(deckA, versionA, "Deck A"),
      checked(deckB, versionB, "Deck B", { cards: [bannedSpell(otherSpell, "Other Spell")] }),
    ]);
    const after = snapshot([
      checked(deckA, versionA, "Deck A", { cards: [bannedSpell()] }),
      checked(deckB, versionB, "Deck B", { cards: [bannedSpell(otherSpell, "Other Spell")] }),
    ]);

    expect(deckValidationChangeNotice(before, after, "catalog")).toBe(
      "Catalog refresh changed 1 saved deck. Deck A: Fixture Spell is newly banned.",
    );
  });

  it("reports a deck whose facts became unknown as couldn't be checked", () => {
    const before = snapshot([checked(deckA, versionA, "Deck A")]);
    const after = snapshot([
      checked(deckA, versionA, "Deck A", {
        state: "unknown",
        issues: ["card-facts-missing"],
        cards: [{ oracleId: spell, name: "Fixture Spell", status: "card-facts-missing" }],
      }),
    ]);

    expect(deckValidationChangeNotice(before, after, "rules")).toBe(
      "Rules update changed 1 saved deck. Deck A couldn't be checked: Fixture Spell is no longer found.",
    );
  });

  it("does not call a Modern deck unchecked, since only Commander decks get this check", () => {
    const modern = (cards: DeckValidationSnapshotCard[]) => {
      const deck = checked(deckA, versionA, "Deck A", { state: "unknown", cards });
      if (deck.check.state === "checked")
        deck.check.validation = {
          schemaVersion: 1,
          state: "unknown",
          format: "modern-paper",
          playableQuantity: 60,
          issues: [],
        };
      return snapshot([deck]);
    };

    expect(
      deckValidationChangeNotice(modern([]), modern([{ ...bannedSpell(), status: "card-facts-missing" }]), "rules"),
    ).toBe("Rules update changed 1 saved deck. Deck A: Fixture Spell is no longer found.");
  });

  it("never calls an unavailable snapshot a clean deck", () => {
    const before = snapshot([checked(deckA, versionA, "Deck A")]);
    const after = snapshot([unknown(deckA, versionA, "Deck A")]);

    expect(deckValidationChangeNotice(before, after, "rules")).toBe(
      "Rules update changed 1 saved deck. Deck A couldn't be checked.",
    );
  });

  it("reports a ban that was lifted", () => {
    const before = snapshot([checked(deckA, versionA, "Deck A", { cards: [bannedSpell()] })]);
    const after = snapshot([checked(deckA, versionA, "Deck A")]);

    expect(deckValidationChangeNotice(before, after, "rules")).toBe(
      "Rules update changed 1 saved deck. Deck A: Fixture Spell is no longer banned.",
    );
  });

  it("reports a validation-state change that names no card", () => {
    const before = snapshot([checked(deckA, versionA, "Deck A")]);
    const after = snapshot([checked(deckA, versionA, "Deck A", { state: "invalid", issues: ["commander-shape"] })]);

    expect(deckValidationChangeNotice(before, after, "catalog")).toBe(
      "Catalog refresh changed 1 saved deck. Deck A: validation is now not legal.",
    );
  });

  it("does not compare a deck edited during the update", () => {
    const before = snapshot([checked(deckA, versionA, "Deck A")]);
    const after = snapshot([checked(deckA, versionB, "Deck A", { cards: [bannedSpell()] })]);

    expect(deckValidationChangeNotice(before, after, "catalog")).toBeNull();
  });
});
