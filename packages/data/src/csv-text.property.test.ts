import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseGenericCollectionCsv } from "./collection-csv.js";
import { CSV_TEXT_ENCODING, decodeCsvText, encodeCsvText } from "./csv-text.js";

// Fixed, reproducible cases; fast-check still reports the seed/path and shrinks failures.
const settings = { seed: 20261002, numRuns: 200 };
const text = fc.oneof(
  fc.string({ maxLength: 80 }),
  fc
    .array(fc.constantFrom("é", "中", "😀", '"', ",", "\r", "\n", "\t", "'", "=", "+", "-", "@", " "), {
      maxLength: 40,
    })
    .map((parts) => parts.join("")),
);
const field = (value: string) => `"${value.replaceAll('"', '""')}"`;

describe("generated collection CSV preservation", () => {
  it("reverses spreadsheet-safe encoding without losing arbitrary text", () => {
    fc.assert(
      fc.property(text, (value) => {
        expect(decodeCsvText(encodeCsvText(value))).toBe(value);
      }),
      settings,
    );
  });

  it("preserves every row's exact printing, finish, quantity and quoted text", () => {
    const row = fc.record({
      printingId: fc.uuid(),
      finish: fc.constantFrom("nonfoil", "foil", "etched"),
      quantity: fc.integer({ min: 1, max: 1_000_000 }),
      name: text.map((value) => `${value} Fixture`),
      collectorNumber: fc.constantFrom("001", "12a", "0007", "42★"),
    });
    fc.assert(
      fc.property(fc.array(row, { minLength: 1, maxLength: 12 }), (rows) => {
        const csv =
          "quantity,name,scryfall_id,set_code,collector_number,finish,text_encoding\r\n" +
          rows
            .map((value) =>
              [
                String(value.quantity),
                field(encodeCsvText(value.name)),
                value.printingId,
                "tst",
                field(value.collectorNumber),
                value.finish,
                CSV_TEXT_ENCODING,
              ].join(","),
            )
            .join("\r\n") +
          "\r\n";
        const preview = parseGenericCollectionCsv(csv);
        expect(preview.state).toBe("ready");
        expect(preview.rows).toHaveLength(rows.length);
        expect(preview.totalQuantity).toBe(rows.reduce((sum, value) => sum + value.quantity, 0));
        preview.rows.forEach((parsed, index) => {
          const expected = rows[index]!;
          expect(parsed.value).toMatchObject({
            name: expected.name.trim(),
            scryfallId: expected.printingId,
            collectorNumber: expected.collectorNumber,
            finish: expected.finish,
            quantity: expected.quantity,
          });
        });
      }),
      settings,
    );
  });

  it("keeps literal apostrophes when no application encoding marker is present", () => {
    fc.assert(
      fc.property(text, (value) => {
        const name = `'${value} Fixture`;
        const preview = parseGenericCollectionCsv(`quantity,name\r\n1,${field(name)}\r\n`);
        expect(preview.state).toBe("ready");
        expect(preview.rows[0]?.value?.name).toBe(name.trim());
      }),
      settings,
    );
  });
});
