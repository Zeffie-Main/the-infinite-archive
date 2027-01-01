import { describe, expect, it } from "vitest";
import {
  compareDeckBuildability,
  type DeckBuildabilityInput,
  type DeckBuildabilityResult,
  deckBuildabilityInputSchema,
} from "./deck-buildability.js";

const id = (kind: number, n = 1) => `${kind}0000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const unknown = { state: "unknown", reason: "not-provided" } as const;
const known = <T>(value: T) => ({ state: "known" as const, value });
const unlocked = { state: "unlocked" } as const;
const printing = (n: number, finish?: "foil" | "nonfoil" | "etched") => ({
  state: "printing",
  printingId: id(5, n),
  finish: finish ? { state: "exact", value: finish } : { state: "any" },
});
const entry = (n = 1, extra: Record<string, unknown> = {}) => ({
  entryId: id(3, n),
  board: "mainboard",
  quantity: 1,
  name: "Authored fixture",
  identity: { state: "known", oracleId: id(4) },
  printing: unlocked,
  ...extra,
});
const lot = (n = 1, extra: Record<string, unknown> = {}) => ({
  lotId: id(6, n),
  collectionId: id(7),
  snapshotId: "head-a",
  oracleId: id(4),
  printingId: id(5),
  finish: "nonfoil",
  language: "en",
  quantity: 1,
  freeQuantity: known(1),
  proxy: known(false),
  ...extra,
});
function fixture(extra: Record<string, unknown> = {}): DeckBuildabilityInput {
  return deckBuildabilityInputSchema.parse({
    deckId: id(1),
    versionId: id(2),
    entries: [entry()],
    scopes: [
      {
        collectionId: id(7),
        displayName: "Fixture binder",
        kind: "binder",
        state: "available",
        activeSnapshotId: "head-a",
      },
    ],
    lots: [lot()],
    basicLandFacts: [{ oracleId: id(4), basic: false }],
    options: {
      collectionIds: [id(7)],
      boards: ["mainboard"],
      includeBasicLands: true,
      useSpecifiedVersions: true,
      lookInOtherDecks: false,
      allowProxies: false,
      languages: null,
    },
    ...extra,
  });
}
function compared(input: unknown): Extract<DeckBuildabilityResult, { state: "compared" }> {
  const result = compareDeckBuildability(input);
  if (result.state !== "compared") throw new Error("Expected a comparison");
  return result;
}

describe("read-only buildability foundation", () => {
  function pooled(extra: Record<string, unknown> = {}) {
    const origin = { collectionId: id(7), snapshotId: "head-a" };
    return fixture({
      entries: [entry(1, { quantity: 2 })],
      sourceHeads: [
        { collectionId: id(7), activeSnapshotId: "head-a" },
        { collectionId: id(7, 2), activeSnapshotId: null },
      ],
      scopes: [
        {
          collectionId: id(7),
          displayName: "Origin binder",
          kind: "binder",
          state: "available",
          activeSnapshotId: "head-a",
        },
        {
          collectionId: id(7, 2),
          displayName: "Moved binder",
          kind: "binder",
          state: "available",
          activeSnapshotId: null,
        },
      ],
      lots: [
        lot(1, { quantity: 2, origin, poolKey: `binder:${id(7)}:lot:${id(6)}` }),
        lot(1, { quantity: 2, collectionId: id(7, 2), origin, poolKey: `binder:${id(7, 2)}:lot:${id(6)}` }),
      ],
      options: { ...fixture().options, collectionIds: [id(7), id(7, 2)] },
      ...extra,
    });
  }
  it("matches disjoint binder pools of one real lot without inventing another owned identity", () => {
    const input = pooled(),
      before = structuredClone(input),
      result = compared(input);
    expect(result.matchedQuantity).toBe(2);
    expect(new Set(result.rows[0]!.candidates.map((row) => row.lot.lotId)).size).toBe(1);
    expect(new Set(result.rows[0]!.candidates.map((row) => row.lot.poolKey)).size).toBe(2);
    expect(input).toEqual(before);
  });
  it("keeps current scope filtering separate from original ownership", () => {
    const input = pooled();
    input.options.collectionIds = [id(7, 2)];
    const result = compared(input);
    expect(result.matchedQuantity).toBe(1);
    expect(result.missingQuantity).toBe(1);
    expect(result.rows[0]!.candidates[0]!.lot.origin).toEqual({ collectionId: id(7), snapshotId: "head-a" });
  });
  it("refuses pooled capacity exceeding original ownership or conflicting physical facts", () => {
    for (const changed of ["quantity", "printingId"]) {
      const input = pooled();
      if (changed === "quantity")
        input.lots.forEach((row) => {
          row.quantity = 1;
        });
      else input.lots[1]!.printingId = id(5, 9) as (typeof input.lots)[1]["printingId"];
      expect(() => compared(input)).toThrow();
    }
  });
  it("requires explicit origin/head bindings and canonical unique location keys", () => {
    for (const change of ["head", "heads", "key", "mixed"]) {
      const input = pooled();
      if (change === "head") input.sourceHeads![0]!.activeSnapshotId = "changed";
      if (change === "heads") delete input.sourceHeads;
      if (change === "key") input.lots[1]!.poolKey = input.lots[0]!.poolKey;
      if (change === "mixed") {
        delete input.lots[0]!.poolKey;
        delete input.lots[0]!.origin;
      }
      expect(() => compared(input)).toThrow();
    }
  });
  it("reports registered capacity only when selected and requested, with explicit action required", () => {
    const input = pooled();
    input.scopes[1]!.kind = "registered-deck";
    input.scopes[1]!.activeSnapshotId = id(2, 2);
    input.lots[1]!.poolKey = `deck:${id(7, 2)}:lot:${id(6)}`;
    expect(compared(input).matchedQuantity).toBe(1);
    input.options.lookInOtherDecks = true;
    const result = compared(input);
    expect(result.matchedQuantity).toBe(2);
    expect(result.rows[0]!.candidates.find((row) => row.locationKind === "registered-deck")!.reasons).toContain(
      "explicit-transfer-required",
    );
  });
  it("counts the deck's own registered collection even when other decks are off", () => {
    const input = pooled();
    const own = input.scopes[1]!;
    own.kind = "registered-deck";
    own.collectionId = id(1);
    own.displayName = "Own registered deck";
    own.activeSnapshotId = "head-a";
    input.lots[1] = {
      ...input.lots[1]!,
      collectionId: id(1),
      poolKey: `deck:${id(1)}:lot:${id(6)}`,
    };
    input.options.collectionIds = [id(7), id(1)];
    const result = compared(input);
    expect(result.matchedQuantity).toBe(2);
    expect(result.rows[0]!.candidates.some((row) => row.locationKind === "registered-deck")).toBe(true);
    expect(result.options.lookInOtherDecks).toBe(false);
  });
  it("pins targets, proves physical quantities and leaves the input untouched", () => {
    const input = fixture({
      entries: [entry(1, { quantity: 3 })],
      lots: [lot(1, { quantity: 2, freeQuantity: known(2) })],
    });
    const before = JSON.stringify(input);
    const result = compared(input);
    expect(result).toMatchObject({
      deckId: id(1),
      versionId: id(2),
      requiredQuantity: 3,
      matchedQuantity: 2,
      missingQuantity: 1,
      unknownQuantity: 0,
    });
    expect(result.rows[0]).toMatchObject({ state: "shortage", matchedQuantity: 2, missingQuantity: 1 });
    expect(result.rows[0]!.candidates[0]).toMatchObject({
      collectionName: "Fixture binder",
      matchedQuantity: 2,
      lot: { lotId: id(6), snapshotId: "head-a", printingId: id(5), language: "en", finish: "nonfoil" },
    });
    expect(JSON.stringify(input)).toBe(before);
  });
  it("reroutes flexible demands instead of starving exact requirements", () => {
    const result = compared(
      fixture({
        entries: [entry(1), entry(2, { printing: printing(1, "foil") })],
        lots: [lot(1, { finish: "foil" }), lot(2)],
      }),
    );
    expect(result).toMatchObject({ matchedQuantity: 2, missingQuantity: 0 });
    expect(result.rows[0]!.candidates.map((c) => c.matchedQuantity)).toEqual([0, 1]);
    expect(result.rows[1]!.candidates.map((c) => c.matchedQuantity)).toEqual([1, 0]);
  });
  it("never uses one copy twice, including duplicate Oracle rows and boards", () => {
    const input = fixture({ entries: [entry(1), entry(2, { board: "commander" })] });
    input.options.boards.push("commander");
    const result = compared(input);
    expect(result).toMatchObject({ requiredQuantity: 2, matchedQuantity: 1, missingQuantity: 1 });
    expect(result.rows.reduce((sum, row) => sum + row.candidates[0]!.matchedQuantity, 0)).toBe(1);
  });
  it("respects exact printing/finish and exposes relaxed alternatives without changing the plan", () => {
    const input = fixture({ entries: [entry(1, { printing: printing(2, "etched") })] });
    expect(compared(input).rows[0]).toMatchObject({ state: "shortage", missingQuantity: 1 });
    input.options.useSpecifiedVersions = false;
    expect(compared(input).rows[0]).toMatchObject({
      state: "matched",
      candidates: [{ lot: { printingId: id(5), finish: "nonfoil" }, matchedQuantity: 1 }],
    });
    expect(input.entries[0]!.printing).toMatchObject({ printingId: id(5, 2), finish: { value: "etched" } });
  });
  it("matches languages exactly and keeps unknown restricted language explicit", () => {
    const input = fixture({ lots: [lot(1, { language: "ja" }), lot(2, { language: null })] });
    input.options.languages = ["en"];
    expect(compared(input).rows[0]).toMatchObject({ state: "unknown", missingQuantity: null });
    input.options.languages = [];
    expect(compared(input).rows[0]).toMatchObject({ state: "shortage", missingQuantity: 1 });
    input.options.languages = ["ja"];
    expect(compared(input).rows[0]).toMatchObject({ state: "matched", matchedQuantity: 1 });
  });
  it("does not invent genuine copies or proxies from missing classification", () => {
    const input = fixture({ lots: [lot(1, { proxy: known(true) }), lot(2, { proxy: unknown })] });
    expect(compared(input).rows[0]).toMatchObject({ state: "unknown", matchedQuantity: 0, missingQuantity: null });
    input.options.allowProxies = true;
    expect(compared(input).rows[0]).toMatchObject({ state: "matched", matchedQuantity: 1 });
    expect(compared(input).rows[0]!.candidates[0]!.lot.proxy).toEqual(known(true));
    expect(compared(fixture({ lots: [] })).matchedQuantity).toBe(0);
  });
  it("keeps reserved quantities unavailable even when other decks are considered", () => {
    const input = fixture({
      scopes: [
        {
          collectionId: id(7),
          displayName: "Fixture registered deck",
          kind: "registered-deck",
          state: "available",
          activeSnapshotId: "head-a",
        },
      ],
      lots: [lot(1, { quantity: 3, freeQuantity: known(0) })],
    });
    expect(compared(input).scopes).toEqual([]);
    input.options.lookInOtherDecks = true;
    const result = compared(input);
    expect(result.rows[0]).toMatchObject({
      state: "shortage",
      matchedQuantity: 0,
      candidates: [
        { state: "excluded", reasons: ["no-free-copies"], locationKind: "registered-deck", lot: { quantity: 3 } },
      ],
    });
    input.lots[0]!.freeQuantity = unknown;
    expect(compared(input).rows[0]).toMatchObject({ state: "unknown", missingQuantity: null });
  });
  it("excludes boards and basic lands explicitly, requiring sourced basic facts", () => {
    const input = fixture({ entries: [entry(1), entry(2, { board: "considering" })] });
    input.options.includeBasicLands = false;
    input.basicLandFacts = [];
    expect(compared(input).rows.map((row) => row.state)).toEqual(["unknown", "excluded"]);
    input.basicLandFacts = [
      {
        oracleId:
          input.entries[0]!.identity.state === "known"
            ? input.entries[0]!.identity.oracleId
            : (() => {
                throw new Error();
              })(),
        basic: true,
      },
    ];
    expect(compared(input)).toMatchObject({ requiredQuantity: 0, matchedQuantity: 0, missingQuantity: 0 });
  });
  it("keeps unresolved requirements unknown without a name fallback", () => {
    const input = fixture({
      entries: [entry(1, { identity: { state: "unknown", unresolvedId: id(8), reason: "unresolved" } })],
    });
    expect(compared(input)).toMatchObject({
      missingQuantity: null,
      unknownQuantity: 1,
      rows: [{ state: "unknown", reasons: ["deck-identity-unknown"] }],
    });
  });
  it("propagates unknown competing capacity across an Oracle group", () => {
    const input = fixture({
      entries: [entry(1), entry(2, { printing: printing(1, "foil") })],
      lots: [lot(1, { finish: "foil" }), lot(2, { printingId: id(5, 2), freeQuantity: unknown })],
    });
    const result = compared(input);
    expect(result.matchedQuantity).toBe(1);
    expect(result.missingQuantity).toBeNull();
    expect(result.rows.find((row) => row.state === "unknown")!.missingQuantity).toBeNull();
    // An unknown-identity lot could resolve to either Oracle; it certifies none.
    expect(compared(fixture({ lots: [lot(1, { oracleId: null })] })).rows[0]).toMatchObject({
      state: "unknown",
      matchedQuantity: 0,
    });
  });
  it("distinguishes available empty holdings from unavailable selected heads", () => {
    const input = fixture({ lots: [] });
    input.scopes[0]!.activeSnapshotId = null;
    expect(compared(input).missingQuantity).toBe(1);
    input.scopes[0]!.state = "unavailable";
    expect(compared(input).missingQuantity).toBeNull();
    input.options.collectionIds = [];
    expect(compared(input).missingQuantity).toBe(1);
  });
  it("keeps unresolved holdings uncertain without repeating them as candidate evidence", () => {
    const input = fixture({
      entries: Array.from({ length: 100 }, (_, n) =>
        entry(n + 1, { identity: { state: "known", oracleId: id(4, n + 1) } }),
      ),
      lots: [...Array.from({ length: 79 }, (_, n) => lot(n + 2, { oracleId: null, language: "ja" })), lot()],
    });
    const result = compared(input);
    expect(result).toMatchObject({
      requiredQuantity: 100,
      matchedQuantity: 1,
      unknownQuantity: 99,
      missingQuantity: null,
    });
    expect(result.rows.flatMap((row) => row.candidates)).toMatchObject([
      { state: "eligible", matchedQuantity: 1, lot: { lotId: id(6), oracleId: id(4) } },
    ]);
    input.options.languages = ["en"];
    const english = compared(input);
    expect(english).toMatchObject({ matchedQuantity: 1, unknownQuantity: 0, missingQuantity: 99 });
    expect(english.rows.flatMap((row) => row.candidates)).toEqual(result.rows.flatMap((row) => row.candidates));
  });
  it.each([unlocked, printing(2, "etched")])(
    "bounds unresolved-only work beyond the old inspection limit (%j)",
    (lock) => {
      const result = compared(
        fixture({
          entries: Array.from({ length: 450 }, (_, n) => entry(n + 1, { printing: lock })),
          lots: Array.from({ length: 450 }, (_, n) => lot(n + 1, { oracleId: null })),
        }),
      );
      const compatible = lock.state === "unlocked";
      expect(result).toMatchObject({
        matchedQuantity: 0,
        unknownQuantity: compatible ? 450 : 0,
        missingQuantity: compatible ? null : 450,
      });
      expect(result.rows.every((row) => row.candidates.length === 0)).toBe(true);
    },
  );
  it.each([
    { printingId: null, finish: null, uncertain: true },
    { printingId: null, finish: "foil", uncertain: true },
    { printingId: id(5), finish: null, uncertain: true },
    { printingId: id(5), finish: "foil", uncertain: true },
    { printingId: null, finish: "nonfoil", uncertain: false },
    { printingId: id(5, 2), finish: null, uncertain: false },
  ])("preserves unresolved printing/finish wildcard compatibility (%j)", ({ uncertain, ...facts }) => {
    const input = fixture({
      entries: [entry(1, { printing: printing(1, "foil") })],
      lots: [lot(1, { oracleId: null, ...facts })],
    });
    expect(compared(input)).toMatchObject({
      matchedQuantity: 0,
      unknownQuantity: uncertain ? 1 : 0,
      missingQuantity: uncertain ? null : 1,
    });
    input.entries = fixture({ entries: [entry(1, { printing: printing(1) })] }).entries;
    expect(compared(input).unknownQuantity).toBe(facts.printingId === id(5, 2) ? 0 : 1);
    input.options.useSpecifiedVersions = false;
    expect(compared(input).unknownQuantity).toBe(1);
  });
  it("propagates unresolved uncertainty from a fully matched row only within its Oracle group", () => {
    const result = compared(
      fixture({
        entries: [
          entry(1, { printing: printing(1) }),
          entry(2, { printing: printing(2) }),
          entry(3, { identity: { state: "known", oracleId: id(4, 2) }, printing: printing(2) }),
        ],
        lots: [lot(), lot(2, { oracleId: null })],
      }),
    );
    expect(result.rows.map((row) => [row.state, row.matchedQuantity, row.missingQuantity])).toEqual([
      ["matched", 1, 0],
      ["unknown", 0, null],
      ["shortage", 0, 1],
    ]);
  });
  it.each([
    { facts: { language: "ja" }, options: { languages: ["en"] }, uncertain: false },
    { facts: { language: null }, options: { languages: ["en"] }, uncertain: true },
    { facts: { language: null }, options: { languages: [] }, uncertain: false },
    { facts: { proxy: known(true) }, options: {}, uncertain: false },
    { facts: { proxy: unknown }, options: {}, uncertain: true },
    { facts: { proxy: known(true) }, options: { allowProxies: true }, uncertain: true },
    { facts: { freeQuantity: known(0) }, options: {}, uncertain: false },
    { facts: { freeQuantity: unknown }, options: {}, uncertain: true },
    { facts: { freeQuantity: unknown, proxy: known(true) }, options: {}, uncertain: false },
  ])("applies global exclusions before unresolved uncertainty (%j)", ({ facts, options, uncertain }) => {
    const input = fixture({ lots: [lot(1, { oracleId: null, ...facts })] });
    Object.assign(input.options, options);
    expect(compared(input)).toMatchObject({
      matchedQuantity: 0,
      unknownQuantity: uncertain ? 1 : 0,
      missingQuantity: uncertain ? null : 1,
      rows: [{ candidates: [] }],
    });
  });
  it("ignores unresolved lots outside selected scopes and gated other decks", () => {
    const input = fixture({ lots: [lot(1, { oracleId: null })] });
    input.options.collectionIds = [];
    expect(compared(input).missingQuantity).toBe(1);
    input.options.collectionIds = [id(7)];
    input.scopes[0]!.kind = "registered-deck";
    expect(compared(input).missingQuantity).toBe(1);
    input.options.lookInOtherDecks = true;
    expect(compared(input).unknownQuantity).toBe(1);
  });
  it("does not let unrelated/unselected uncertain inventory poison the result", () => {
    const input = fixture({ lots: [lot(1, { oracleId: id(4, 2), proxy: unknown })] });
    expect(compared(input).missingQuantity).toBe(1);
    input.options.collectionIds = [];
    expect(compared(input).rows[0]!.candidates).toEqual([]);
  });
  it("is deterministic under entry, lot, scope, fact and option order changes", () => {
    const input = fixture({ entries: [entry(1), entry(2)], lots: [lot(1), lot(2)] });
    input.scopes.push({
      collectionId: id(7, 2),
      displayName: "Empty",
      kind: "binder",
      state: "available",
      activeSnapshotId: null,
    });
    input.options.collectionIds.push(id(7, 2));
    input.options.boards.push("commander");
    input.options.languages = ["ja", "en"];
    const expected = compared(input);
    input.entries.reverse();
    input.lots.reverse();
    input.scopes.reverse();
    input.basicLandFacts.reverse();
    input.options.collectionIds.reverse();
    input.options.boards.reverse();
    input.options.languages.reverse();
    expect(compared(input)).toEqual(expected);
  });
  it("refuses duplicate identities, unpinned lots, malformed capacities and implicit choices", () => {
    const input = fixture();
    for (const invalid of [
      { ...input, lots: [input.lots[0], input.lots[0]] },
      { ...input, entries: [input.entries[0], input.entries[0]] },
      { ...input, scopes: [input.scopes[0], input.scopes[0]] },
      { ...input, lots: [lot(1, { snapshotId: "old-head" })] },
      { ...input, lots: [lot(1, { quantity: 1, freeQuantity: known(2) })] },
      { ...input, lots: [lot(1, { quantity: Number.MAX_SAFE_INTEGER })] },
      { ...input, options: { ...input.options, collectionIds: [id(7, 9)] } },
      { ...input, options: { ...input.options, boards: ["mainboard", "mainboard"] } },
      { ...input, options: { collectionIds: [id(7)] } },
      { ...input, inventOwnership: true },
    ])
      expect(() => compareDeckBuildability(invalid)).toThrow();
  });
  it("bounds a dense comparison graph with an explicit unavailable result", () => {
    const input = fixture({
      entries: Array.from({ length: 450 }, (_, n) => entry(n + 1)),
      lots: Array.from({ length: 450 }, (_, n) => lot(n + 1)),
    });
    expect(compareDeckBuildability(input)).toMatchObject({ state: "unavailable", reason: "comparison-too-large" });
  });
  it("agrees with an independent exhaustive tiny-copy matcher", () => {
    for (let seed = 0; seed < 96; seed++) {
      const requirements = [
        entry(1, {
          quantity: 1 + (seed % 2),
          printing: seed % 3 === 0 ? unlocked : printing(1, seed % 3 === 1 ? "foil" : undefined),
        }),
        entry(2, { printing: seed % 4 === 0 ? printing(2) : unlocked }),
      ];
      const physical = [
        lot(1, { finish: seed % 2 ? "foil" : "nonfoil", quantity: 2, freeQuantity: known(2) }),
        lot(2, { printingId: id(5, 2), proxy: known(seed % 5 === 0) }),
      ];
      const copies = physical.flatMap((item) => Array.from({ length: item.freeQuantity.value }, () => item));
      const demand = requirements.map((row) => row.quantity);
      function exhaustive(at: number): number {
        if (at === copies.length) return 0;
        const copy = copies[at]!;
        let best = exhaustive(at + 1);
        for (let index = 0; index < requirements.length; index++) {
          const req = requirements[index]!;
          const lock = req.printing as {
            state: string;
            printingId?: string;
            finish?: { state: string; value?: string };
          };
          const permitted =
            !copy.proxy.value &&
            (lock.state === "unlocked" ||
              (lock.printingId === copy.printingId &&
                (lock.finish?.state !== "exact" || lock.finish.value === copy.finish)));
          if (!permitted || demand[index]! <= 0) continue;
          demand[index]!--;
          best = Math.max(best, 1 + exhaustive(at + 1));
          demand[index]!++;
        }
        return best;
      }
      const result = compared(fixture({ entries: requirements, lots: physical }));
      expect(result.matchedQuantity, `seed ${seed}`).toBe(exhaustive(0));
      expect(result.matchedQuantity + result.missingQuantity!).toBe(result.requiredQuantity);
      for (const physicalLot of physical)
        expect(
          result.rows.reduce(
            (sum, row) =>
              sum +
              row.candidates
                .filter((c) => c.lot.lotId === physicalLot.lotId)
                .reduce((total, c) => total + c.matchedQuantity, 0),
            0,
          ),
        ).toBeLessThanOrEqual(physicalLot.freeQuantity.value);
    }
  });
});
