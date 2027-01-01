import { describe, expect, it } from "vitest";
import type { DeckEntry } from "@mtg-tool/shared";
import { computeDeckStats, deckEntryMatchesStatFocus, statFocusCount, type StatFocus } from "./deck-stats.js";

const known = (value: string | number | string[]) => ({ state: "known" as const, value });
const unknown = { state: "unknown" as const, reason: "not-provided" as const };
const entry = (entryId: string, quantity: number, board: DeckEntry["board"] = "mainboard") =>
  ({ entryId, quantity, board }) as DeckEntry;
const fact = (entryId: string, type: string, manaValue: number | null, colors: string[] | null) =>
  [
    entryId,
    {
      entryId,
      type: known(type),
      manaValue: manaValue === null ? unknown : known(manaValue),
      colors: colors === null ? unknown : known(colors),
    },
  ] as const;

describe("computeDeckStats", () => {
  it("buckets the curve without lands, caps high costs, and counts colors and primary types", () => {
    const stats = computeDeckStats(
      [entry("a", 1, "commander"), entry("b", 2), entry("c", 10), entry("d", 1), entry("e", 1, "sideboard")],
      new Map([
        fact("a", "Legendary Creature — Elf", 3, ["G", "W"]),
        fact("b", "Artifact Creature — Golem", 9, []),
        fact("c", "Basic Land — Forest", 0, []),
        fact("d", "Instant", 1, ["U"]),
        fact("e", "Sorcery", 2, ["R"]),
      ] as never),
    );
    expect(stats.total).toBe(14);
    expect(stats.curve[3]).toBe(1);
    expect(stats.curve[1]).toBe(1);
    expect(stats.curve[7]).toBe(2);
    expect(stats.curve[0]).toBe(0);
    expect(stats.averageManaValue).toBe(5.5);
    expect(stats.types).toMatchObject({ Creature: 3, Land: 10, Instant: 1, Sorcery: 0 });
    expect(stats.colors).toMatchObject({ G: 1, W: 1, U: 1, R: 0, C: 12 });
    expect(stats.unknown).toBe(0);
  });

  it("never guesses: missing facts are reported as unknown, not bucketed", () => {
    const stats = computeDeckStats(
      [entry("a", 2), entry("b", 1), entry("c", 3)],
      new Map([fact("b", "Creature — Bear", null, ["G"])] as never),
    );
    expect(stats.unknown).toBe(6);
    expect(stats.types.Creature).toBe(1);
    expect(stats.curve.every((count) => count === 0)).toBe(true);
    expect(stats.averageManaValue).toBeNull();
  });

  it("weights the average by quantity and leaves unknown mana values out", () => {
    const stats = computeDeckStats(
      [entry("a", 2), entry("b", 1), entry("c", 1)],
      new Map([
        fact("a", "Instant", 1, ["U"]),
        fact("b", "Sorcery", 4, ["B"]),
        fact("c", "Creature — Bear", null, ["G"]),
      ] as never),
    );
    expect(stats.averageManaValue).toBe(2);
    expect(stats.unknown).toBe(1);
    expect(stats.curve[4]).toBe(1);
  });

  it("counts a zero-cost nonland in bucket 0 while a land and an unknown value stay out", () => {
    const stats = computeDeckStats(
      [entry("zero", 2), entry("land", 3), entry("unknown", 1)],
      new Map([
        fact("zero", "Artifact", 0, []),
        fact("land", "Land — Forest", 0, []),
        fact("unknown", "Instant", null, ["U"]),
      ] as never),
    );
    expect(stats.curve[0]).toBe(2);
    expect(stats.curve.reduce((sum, count) => sum + count, 0)).toBe(2);
    expect(stats.types.Land).toBe(3);
    expect(stats.unknown).toBe(1);
    expect(stats.averageManaValue).toBe(0);
  });

  it("counts a spell//land as a Land and also on the curve at its spell mana value", () => {
    const stats = computeDeckStats([entry("bala", 1)], new Map([fact("bala", "Sorcery // Land", 3, ["G"])] as never));
    expect(stats.total).toBe(1);
    expect(stats.types.Land).toBe(1);
    expect(stats.types.Sorcery).toBe(0);
    expect(stats.curve[3]).toBe(1);
    expect(stats.curve.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(stats.averageManaValue).toBe(3);
    expect(stats.unknown).toBe(0);
  });

  it("counts a split/fuse card once at its combined mana value", () => {
    const stats = computeDeckStats([entry("fire", 1)], new Map([fact("fire", "Instant", 4, ["U", "R"])] as never));
    expect(stats.total).toBe(1);
    expect(stats.types.Instant).toBe(1);
    expect(stats.curve[4]).toBe(1);
    expect(stats.curve.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(stats.averageManaValue).toBe(4);
  });

  it("uses the front face for transform and adventure cards and keeps Dryad Arbor land-only", () => {
    const stats = computeDeckStats(
      [entry("transform", 1), entry("adventure", 1), entry("arbor", 1)],
      new Map([
        fact("transform", "Creature — Human // Creature — Werewolf", 2, ["R"]),
        fact("adventure", "Creature — Human Wizard // Instant", 3, ["U"]),
        fact("arbor", "Land Creature — Forest Dryad", 0, ["G"]),
      ] as never),
    );
    expect(stats.total).toBe(3);
    expect(stats.types).toMatchObject({ Creature: 2, Land: 1, Instant: 0 });
    expect(stats.curve[2]).toBe(1);
    expect(stats.curve[3]).toBe(1);
    expect(stats.curve[0]).toBe(0);
    expect(stats.curve.reduce((sum, count) => sum + count, 0)).toBe(2);
    expect(stats.averageManaValue).toBe(2.5);
    expect(stats.unknown).toBe(0);
  });

  it("weights multiface quantities and keeps missing type or mana value facts unknown", () => {
    const stats = computeDeckStats(
      [entry("bala", 4), entry("noType", 1), entry("noValue", 1)],
      new Map([
        fact("bala", "Sorcery // Land", 3, ["G"]),
        ["noType", { entryId: "noType", type: unknown, manaValue: known(5), colors: known(["B"]) }],
        fact("noValue", "Instant // Instant", null, ["U"]),
      ] as never),
    );
    expect(stats.total).toBe(6);
    expect(stats.types.Land).toBe(4);
    expect(stats.curve[3]).toBe(4);
    expect(stats.curve.reduce((sum, count) => sum + count, 0)).toBe(4);
    expect(stats.averageManaValue).toBe(3);
    expect(stats.unknown).toBe(2);
  });

  it("keeps a multiface card with no joined type facts unknown instead of guessing a face or zero", () => {
    const stats = computeDeckStats(
      [entry("mdfc", 2)],
      new Map([["mdfc", { entryId: "mdfc", type: unknown, manaValue: known(3), colors: known(["G"]) }]] as never),
    );
    expect(stats.total).toBe(2);
    expect(stats.unknown).toBe(2);
    expect(stats.types.Land).toBe(0);
    expect(stats.curve.every((count) => count === 0)).toBe(true);
    expect(stats.averageManaValue).toBeNull();
  });
});

describe("deckEntryMatchesStatFocus", () => {
  const facts = new Map<
    string,
    Parameters<typeof computeDeckStats>[1] extends ReadonlyMap<string, infer F> ? F : never
  >([
    fact("bear", "Creature", 2, ["G"]),
    fact("rock", "Artifact", 2, []),
    fact("bala", "Sorcery // Land", 3, ["G"]),
    fact("forest", "Basic Land", 0, []),
    fact("big", "Creature", 9, ["R", "G"]),
    fact("nomv", "Instant", null, null),
  ] as never[]);
  const ids = ["bear", "rock", "bala", "forest", "big", "nomv", "missing"];
  const matching = (focus: StatFocus, board: DeckEntry["board"] = "mainboard") =>
    ids.filter((id) => deckEntryMatchesStatFocus(entry(id, 1, board), facts.get(id), focus));

  it("matches a curve bar exactly: nonland front faces at that value, capped at 7+", () => {
    expect(matching({ kind: "curve", value: 2 })).toEqual(["bear", "rock"]);
    expect(matching({ kind: "curve", value: 3 })).toEqual(["bala"]);
    expect(matching({ kind: "curve", value: 7 })).toEqual(["big"]);
  });

  it("matches colours, with colorless meaning a known empty colour list", () => {
    expect(matching({ kind: "color", value: "G" })).toEqual(["bear", "bala", "big"]);
    expect(matching({ kind: "color", value: "C" })).toEqual(["rock", "forest"]);
  });

  it("matches the primary type, counting a spell//land as a Land", () => {
    expect(matching({ kind: "type", value: "Land" })).toEqual(["bala", "forest"]);
    expect(matching({ kind: "type", value: "Creature" })).toEqual(["bear", "big"]);
  });

  it("never matches unknown facts or entries on boards the charts skip", () => {
    for (const focus of [
      { kind: "type", value: "Instant" },
      { kind: "color", value: "C" },
    ] as StatFocus[])
      expect(matching(focus)).not.toContain("missing");
    expect(matching({ kind: "type", value: "Instant" })).toEqual(["nomv"]);
    expect(matching({ kind: "curve", value: 0 })).toEqual([]);
    expect(matching({ kind: "type", value: "Creature" }, "sideboard")).toEqual([]);
  });

  it("agrees with every bar count from computeDeckStats", () => {
    const entries = ids.map((id) => entry(id, 1));
    const stats = computeDeckStats(entries, facts);
    const focuses: StatFocus[] = [
      ...stats.curve.map((_, value) => ({ kind: "curve", value }) as const),
      ...(["W", "U", "B", "R", "G", "C"] as const).map((value) => ({ kind: "color", value }) as const),
      ...(["Creature", "Artifact", "Instant", "Sorcery", "Land"] as const).map(
        (value) => ({ kind: "type", value }) as const,
      ),
    ];
    for (const focus of focuses) {
      expect(matching(focus).length).toBe(statFocusCount(stats, focus));
    }
  });
});
