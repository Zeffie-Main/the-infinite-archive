import { cardSearchMatchSchema, type DeckEntry } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import {
  addOrRaiseEntry,
  buildConstructionEntry,
  commanderMoveRefusal,
  replaceCommanderEntry,
} from "./construction-entry.js";

const match = cardSearchMatchSchema.parse({
  oracleId: "11111111-1111-4111-8111-111111111111",
  canonicalName: "First Seen Card",
  matchedName: "First Seen Card",
  matchKind: "primary",
  sourceSnapshotId: "77777777-7777-4777-8777-777777777777",
  defaultFinish: "nonfoil",
  preview: {
    printingId: "22222222-2222-4222-8222-222222222222",
    faceIndex: -1,
    setCode: "tst",
  },
});

describe("deck construction card selection", () => {
  it("locks the exact preview printing and its supported default finish", () => {
    expect(buildConstructionEntry(match, "mainboard", "33333333-3333-4333-8333-333333333333")).toMatchObject({
      board: "mainboard",
      identity: { state: "known", oracleId: match.oracleId },
      printing: {
        state: "printing",
        printingId: match.preview?.printingId,
        finish: { state: "exact", value: "nonfoil" },
      },
    });
  });

  it("uses an exact printed-name match when no image preview is available", () => {
    expect(
      buildConstructionEntry(
        cardSearchMatchSchema.parse({
          ...match,
          preview: undefined,
          matchKind: "printed",
          printingId: "44444444-4444-4444-8444-444444444444",
        }),
        "sideboard",
        "55555555-5555-4555-8555-555555555555",
      ).printing,
    ).toEqual({
      state: "printing",
      printingId: "44444444-4444-4444-8444-444444444444",
      finish: { state: "exact", value: "nonfoil" },
    });
  });

  it("uses the service's Add-card printing instead of the preview", () => {
    expect(
      buildConstructionEntry(
        {
          ...match,
          addPrinting: {
            printingId: "88888888-8888-4888-8888-888888888888",
            finish: "foil",
            faceIndex: -1,
            imageSize: "normal",
            smallImage: true,
          },
        },
        "mainboard",
        "33333333-3333-4333-8333-333333333333",
      ).printing,
    ).toEqual({
      state: "printing",
      printingId: "88888888-8888-4888-8888-888888888888",
      finish: { state: "exact", value: "foil" },
    });
  });

  it("adds by Oracle identity with the app default when no printing is known", () => {
    expect(
      buildConstructionEntry({ ...match, preview: undefined }, "mainboard", "66666666-6666-4666-8666-666666666666")
        .printing,
    ).toEqual({ state: "unlocked" });
  });

  it.each(["foil", "etched"] as const)("retains a catalog-supported %s default", (defaultFinish) => {
    expect(
      buildConstructionEntry({ ...match, defaultFinish }, "mainboard", "66666666-6666-4666-8666-666666666666").printing,
    ).toMatchObject({
      finish: { state: "exact", value: defaultFinish },
    });
  });

  it("leaves the printing unlocked instead of inventing a finish", () => {
    expect(
      buildConstructionEntry(
        { ...match, defaultFinish: undefined },
        "mainboard",
        "66666666-6666-4666-8666-666666666666",
      ).printing,
    ).toEqual({ state: "unlocked" });
  });
});

describe("adding a card already in the deck", () => {
  const entry = (
    entryId: string,
    board: DeckEntry["board"] = "mainboard",
    quantity = 1,
    printingId = "22222222-2222-4222-8222-222222222222",
    finish: "nonfoil" | "foil" = "nonfoil",
  ) =>
    buildConstructionEntry(
      {
        ...match,
        quantity,
        preview: { printingId },
        defaultFinish: finish,
      },
      board,
      entryId,
    );

  it("prefers the exact printing over an earlier other-printing row", () => {
    const first = entry("11111111-1111-4111-8111-111111111111", "mainboard", 1, "33333333-3333-4333-8333-333333333333");
    const exact = entry("22222222-2222-4222-8222-222222222223", "mainboard", 2);
    const added = entry("22222222-2222-4222-8222-222222222224");
    const result = addOrRaiseEntry([first, exact], added);
    expect(result.raised).toEqual({ ...exact, quantity: 3 });
    expect(result.entries).toEqual([first, { ...exact, quantity: 3 }]);
  });

  it("raises the first other-printing row without changing its printing when no exact match exists", () => {
    const other = entry(
      "11111111-1111-4111-8111-111111111111",
      "mainboard",
      2,
      "33333333-3333-4333-8333-333333333333",
      "foil",
    );
    const added = entry("22222222-2222-4222-8222-222222222224");
    const result = addOrRaiseEntry([other], added);
    expect(result.raised).toEqual({ ...other, quantity: 3 });
    expect(result.raised?.printing).toEqual(other.printing);
    expect(result.entries).toEqual([{ ...other, quantity: 3 }]);
  });

  it("appends the same card on another board", () => {
    const existing = entry("11111111-1111-4111-8111-111111111111");
    const added = entry("22222222-2222-4222-8222-222222222224", "sideboard");
    expect(addOrRaiseEntry([existing], added)).toEqual({ entries: [existing, added], raised: null });
  });

  it("appends a Commander instead of raising an existing Commander row", () => {
    const existing = entry("11111111-1111-4111-8111-111111111111", "commander");
    const added = entry("22222222-2222-4222-8222-222222222224", "commander");
    expect(addOrRaiseEntry([existing], added)).toEqual({ entries: [existing, added], raised: null });
  });

  it("raises by the added amount", () => {
    const existing = entry("11111111-1111-4111-8111-111111111111", "mainboard", 2);
    const added = entry("22222222-2222-4222-8222-222222222224", "mainboard", 3);
    expect(addOrRaiseEntry([existing], added).raised).toEqual({ ...existing, quantity: 5 });
  });

  it("leaves the input array unchanged", () => {
    const existing = entry("11111111-1111-4111-8111-111111111111");
    const entries = [existing];
    const before = structuredClone(entries);
    const result = addOrRaiseEntry(entries, entry("22222222-2222-4222-8222-222222222224"));
    expect(result.raised?.quantity).toBe(2);
    expect(entries).toEqual(before);
  });
});

const ida = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
describe("commander board moves", () => {
  const e = (entryId: string, board: "commander" | "mainboard") => buildConstructionEntry(match, board, entryId);
  it("allows another Commander and refuses only a multi-copy entry", () => {
    const entry = e(ida, "mainboard");
    expect(commanderMoveRefusal(entry)).toBeNull();
    expect(commanderMoveRefusal({ ...entry, quantity: 2 })).toBe("quantity must be 1");
    expect(commanderMoveRefusal(e(ida, "commander"))).toBeNull();
  });
});

describe("replace as Commander", () => {
  const commanderA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const commanderB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const moving = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const entries = [
    buildConstructionEntry(match, "commander", commanderA),
    buildConstructionEntry(match, "commander", commanderB),
    buildConstructionEntry(match, "mainboard", moving),
  ];

  it("moves one chosen Commander back and preserves every other Commander", () => {
    const before = structuredClone(entries);
    const result = replaceCommanderEntry(entries, moving, commanderB);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.replacedName).toBe("First Seen Card");
    expect(result.entries.map(({ entryId, board }) => [entryId, board])).toEqual([
      [commanderA, "commander"],
      [commanderB, "mainboard"],
      [moving, "commander"],
    ]);
    // One pure replacement, and the input stays untouched for a single Undo revision.
    expect(entries).toEqual(before);
  });

  it("refuses a stale or non-Commander choice before changing any entry", () => {
    const before = structuredClone(entries);
    expect(replaceCommanderEntry(entries, moving, "dddddddd-dddd-4ddd-8ddd-dddddddddddd")).toEqual({
      ok: false,
      error: "The Commander changed. Reopen the menu and choose again.",
    });
    expect(replaceCommanderEntry(entries, moving, moving)).toEqual({
      ok: false,
      error: "The Commander changed. Reopen the menu and choose again.",
    });
    expect(replaceCommanderEntry(entries, commanderA, commanderB)).toEqual({
      ok: false,
      error: "This card is already the Commander.",
    });
    expect(replaceCommanderEntry(entries, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", commanderB)).toEqual({
      ok: false,
      error: "This card is no longer in the active deck.",
    });
    expect(entries).toEqual(before);
  });
});
