import type { DeckVersionComparison, DeckVersionSummary } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { changeLines, changePairs } from "./deck-change-log.js";

const version = (revision: number) => ({ versionId: `v${revision}`, revision }) as DeckVersionSummary;

describe("deck change log (#965)", () => {
  it("pairs each revision with its predecessor, newest first, and has no pair for a lone revision", () => {
    const pairs = changePairs([version(1), version(3), version(2)]);
    expect(pairs.map((pair) => [pair.before.revision, pair.after.revision])).toEqual([
      [2, 3],
      [1, 2],
    ]);
    expect(changePairs([version(1)])).toEqual([]);
  });

  it("writes signed per-card lines and none for an unchanged pair", () => {
    const row = (name: string, beforeQuantity: number, afterQuantity: number) => ({
      name,
      beforeQuantity,
      afterQuantity,
    });
    expect(
      changeLines({ entryChanges: [row("Sol Ring", 0, 1), row("Island", 5, 3)] } as DeckVersionComparison),
    ).toEqual(["Sol Ring +1", "Island −2"]);
    expect(changeLines({ entryChanges: [] } as unknown as DeckVersionComparison)).toEqual([]);
  });
});
