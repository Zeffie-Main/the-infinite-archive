import { describe, expect, it } from "vitest";
import { deckEntryIdSchema, type DeckEntry } from "@mtg-tool/shared";
import { validationFixDestination } from "./validation-help.js";

const entryId = (value: string) => deckEntryIdSchema.parse(value);
const known = (id: string): Pick<DeckEntry, "entryId" | "identity"> => ({
  entryId: entryId(`10000000-0000-4000-8000-00000000000${id}`),
  identity: { state: "known", oracleId: "50000000-0000-4000-8000-000000000001" } as DeckEntry["identity"],
});
const unmatched = (id: string): Pick<DeckEntry, "entryId" | "identity"> => ({
  entryId: entryId(`10000000-0000-4000-8000-00000000000${id}`),
  identity: { state: "unknown", unresolvedId: "unresolved", reason: "unresolved" } as DeckEntry["identity"],
});

describe("Validation Fix now destinations", () => {
  it("opens the card-data screen for every missing-card-facts issue", () => {
    for (const issue of [
      "card-facts-missing",
      "copy-facts-unknown",
      "commander-color-unknown",
      "card-color-unknown",
    ] as const)
      expect(validationFixDestination(issue, [known("1")])).toEqual({ kind: "settings" });
  });
  it("jumps to the first unmatched card's row for an unresolved identity", () => {
    expect(validationFixDestination("identity-unknown", [known("1"), unmatched("2"), unmatched("3")])).toEqual({
      kind: "card",
      entryId: entryId("10000000-0000-4000-8000-000000000002"),
    });
  });
  it("leaves the button out when nothing can be fixed", () => {
    expect(validationFixDestination("identity-unknown", [known("1")])).toBeUndefined();
    expect(validationFixDestination("duplicate-name", [unmatched("2")])).toBeUndefined();
    expect(validationFixDestination("count-under", [])).toBeUndefined();
  });
});
