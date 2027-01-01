import { deckEntrySchema, deckPrintingOptionSchema, oracleIdSchema } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { moveOnePrintingCopy, pinEntryPrinting, setPrintingQuantity } from "./printing-quantity.js";

const oracleId = "10000000-0000-4000-8000-000000000001";
const printingA = "20000000-0000-4000-8000-000000000001";
const printingB = "20000000-0000-4000-8000-000000000002";
const option = deckPrintingOptionSchema.parse({
  printingId: printingB,
  finish: "foil",
  eligible: true,
  canonicalName: "Fixture",
  setCode: "tst",
  collectorNumber: "2",
  language: "en",
});
const entry = (id: number, printingId: string, quantity: number, board = "mainboard", finish = "foil") =>
  deckEntrySchema.parse({
    entryId: `30000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    name: "Fixture",
    quantity,
    board,
    identity: { state: "known", oracleId },
    printing: { state: "printing", printingId, finish: { state: "exact", value: finish } },
  });
const newId = "30000000-0000-4000-8000-000000000099";
describe("exact printing quantity", () => {
  it("adds a different printing without replacing the selected printing or board", () => {
    const source = [entry(1, printingA, 3)];
    const result = setPrintingQuantity(source, source[0]!.entryId, option, 2, newId);
    expect(result[0]).toEqual(source[0]);
    expect(result[1]).toEqual(entry(99, printingB, 2));
    expect(source).toEqual([entry(1, printingA, 3)]);
  });
  it("counts all boards, adds on the selected board, reduces it first and preserves other finishes", () => {
    const source = [
      entry(1, printingA, 3),
      entry(2, printingB, 2, "sideboard"),
      entry(3, printingB, 4),
      entry(4, printingB, 8, "mainboard", "nonfoil"),
    ];
    expect(setPrintingQuantity(source, source[0]!.entryId, option, 7, newId).map((row) => row.quantity)).toEqual([
      3, 2, 5, 8,
    ]);
    const reduced = setPrintingQuantity(source, source[0]!.entryId, option, 1, newId);
    expect(reduced).toEqual([source[0], { ...source[1], quantity: 1 }, source[3]]);
    expect(setPrintingQuantity(source, source[0]!.entryId, option, 0, newId)).toEqual([source[0], source[3]]);
  });
  const unlocked = (id: number, quantity: number, board = "mainboard") => ({
    ...entry(id, printingA, quantity, board),
    printing: { state: "unlocked" as const },
  });
  it("pins the card's no-printing copies first, so a printing change keeps the count (#810)", () => {
    const abrade = [unlocked(1, 2)];
    const result = setPrintingQuantity(abrade, abrade[0]!.entryId, option, 1, newId);
    expect(result).toEqual([unlocked(1, 1), entry(99, printingB, 1)]);
    expect(result.reduce((sum, row) => sum + row.quantity, 0)).toBe(2);
    // Past the no-printing copies, it appends; a fully pinned entry is replaced, not duplicated.
    expect(setPrintingQuantity(abrade, abrade[0]!.entryId, option, 3, newId)).toEqual([entry(99, printingB, 3)]);
    const merged = [unlocked(1, 1), entry(2, printingB, 1)];
    expect(setPrintingQuantity(merged, merged[0]!.entryId, option, 2, newId)).toEqual([entry(2, printingB, 2)]);
  });
  it("leaves other boards and other Oracle identities alone and still adds a second exact printing", () => {
    const otherOracle = {
      ...unlocked(3, 4),
      identity: { state: "known" as const, oracleId: oracleIdSchema.parse("10000000-0000-4000-8000-000000000002") },
    };
    const source = [entry(1, printingA, 1), unlocked(2, 2, "sideboard"), otherOracle];
    expect(setPrintingQuantity(source, source[0]!.entryId, option, 1, newId)).toEqual([
      ...source,
      entry(99, printingB, 1),
    ]);
  });
  it.each([-1, 1.5, NaN, Infinity, 10_001])("rejects invalid quantity %s", (quantity) => {
    const source = [entry(1, printingA, 1)];
    expect(() => setPrintingQuantity(source, source[0]!.entryId, option, quantity, newId)).toThrow("whole number");
  });
  it("rejects unknown selection and unavailable finishes without changing entries", () => {
    const source = [entry(1, printingA, 1)];
    expect(() => setPrintingQuantity(source, newId, option, 1, newId)).toThrow("no longer");
    expect(() => setPrintingQuantity(source, source[0]!.entryId, { ...option, finish: null }, 1, newId)).toThrow(
      "unavailable",
    );
  });
});

it("pins an unassigned finish before changing quantities and merges matching rows", () => {
  const current = deckPrintingOptionSchema.parse({ ...option, printingId: printingA, finish: "nonfoil" });
  const source = [
    {
      ...entry(1, printingA, 1),
      printing: { state: "printing" as const, printingId: current.printingId, finish: { state: "any" as const } },
    },
  ];
  const pinned = pinEntryPrinting(source, source[0]!.entryId, current, newId);
  const added = setPrintingQuantity(pinned, source[0]!.entryId, option, 1, newId);
  expect(setPrintingQuantity(added, source[0]!.entryId, current, 0, newId)).toEqual([entry(99, printingB, 1)]);
  expect(setPrintingQuantity(pinned, source[0]!.entryId, current, 0, newId)).toEqual([]);
  expect(setPrintingQuantity(pinned, source[0]!.entryId, current, 2, newId)).toEqual([
    entry(1, printingA, 2, "mainboard", "nonfoil"),
  ]);
  expect(source[0]!.printing.finish.state).toBe("any");
  expect(
    pinEntryPrinting([...source, entry(2, printingA, 1, "mainboard", "nonfoil")], source[0]!.entryId, current, newId),
  ).toEqual([entry(2, printingA, 2, "mainboard", "nonfoil")]);
});

describe("one copy to another printing", () => {
  const unlocked = (id: number, quantity: number, board = "mainboard") => ({
    ...entry(id, printingA, quantity, board),
    printing: { state: "unlocked" as const },
  });
  const perBoard = (rows: readonly { board: string; quantity: number }[]) =>
    rows.reduce<Record<string, number>>(
      (sums, row) => ({ ...sums, [row.board]: (sums[row.board] ?? 0) + row.quantity }),
      {},
    );
  /** Every move keeps each board's total and leaves its input alone. */
  const move = (rows: Parameters<typeof moveOnePrintingCopy>[0], choice = option, from = rows[0]!.entryId) => {
    const before = structuredClone(rows);
    const result = moveOnePrintingCopy(rows, from, choice, newId);
    expect(rows).toEqual(before);
    expect(perBoard(result.entries)).toEqual(perBoard(rows));
    return result;
  };

  it("changes a single copy's own row", () => {
    const source = [entry(1, printingA, 1)];
    expect(move(source)).toEqual({ entries: [entry(1, printingB, 1)], entryId: source[0]!.entryId });
  });

  it("splits one of four copies off, right after its row, and the next click joins it", () => {
    const source = [entry(1, printingA, 4), entry(2, printingA, 1, "sideboard")];
    const first = move(source);
    expect(first.entries).toEqual([entry(1, printingA, 3), entry(99, printingB, 1), source[1]]);
    expect(first.entryId).toBe(source[0]!.entryId);
    const second = move(first.entries);
    expect(second.entries).toEqual([entry(1, printingA, 2), entry(99, printingB, 2), source[1]]);
    expect(second.entryId).toBe(source[0]!.entryId);
  });

  it("empties the row into one that already has the printing, and shows that one", () => {
    const target = entry(2, printingB, 3);
    expect(move([entry(1, printingA, 1), target])).toEqual({
      entries: [{ ...target, quantity: 4 }],
      entryId: target.entryId,
    });
  });

  it("never joins a row on another board, of another card or of another finish", () => {
    const others = [
      entry(2, printingB, 2, "sideboard"),
      entry(3, printingB, 1, "mainboard", "nonfoil"),
      {
        ...entry(4, printingB, 1),
        identity: { state: "known" as const, oracleId: oracleIdSchema.parse("10000000-0000-4000-8000-000000000002") },
      },
    ];
    expect(move([entry(1, printingA, 2), ...others]).entries).toEqual([
      entry(1, printingA, 1),
      entry(99, printingB, 1),
      ...others,
    ]);
  });

  it("takes the finish of the choice, so a foil can move to a printing without one", () => {
    const nonfoil = deckPrintingOptionSchema.parse({ ...option, finish: "nonfoil" });
    expect(move([entry(1, printingA, 2)], nonfoil).entries).toEqual([
      entry(1, printingA, 1),
      entry(99, printingB, 1, "mainboard", "nonfoil"),
    ]);
  });

  it("works from a row without a printing and from one with any finish", () => {
    expect(move([unlocked(1, 2)]).entries).toEqual([unlocked(1, 1), entry(99, printingB, 1)]);
    const any = {
      ...entry(1, printingB, 1),
      printing: { ...entry(1, printingB, 1).printing, finish: { state: "any" as const } },
    } as ReturnType<typeof entry>;
    expect(move([any]).entries).toEqual([entry(1, printingB, 1)]);
  });

  it("changes nothing for the printing it already has", () => {
    const source = [entry(1, printingB, 2)];
    expect(move(source)).toEqual({ entries: source, entryId: source[0]!.entryId });
  });

  it("refuses an unavailable printing and a row that is gone", () => {
    const source = [entry(1, printingA, 1)];
    const from = source[0]!.entryId;
    for (const choice of [
      { ...option, finish: null },
      { ...option, eligible: false },
    ])
      expect(() => moveOnePrintingCopy(source, from, choice, newId)).toThrow("This printing is unavailable.");
    expect(() => moveOnePrintingCopy(source, newId, option, newId)).toThrow("no longer in the active deck");
  });
});
