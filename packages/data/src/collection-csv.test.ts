import { describe, expect, it } from "vitest";
import { genericCollectionCsvRequirements, parseGenericCollectionCsv } from "./collection-csv.js";

describe("generic collection CSV contract", () => {
  it("publishes the minimum name and printing-ID alternatives", () => {
    expect(genericCollectionCsvRequirements.requiredForEveryRow).toEqual(["quantity"]);
    expect(genericCollectionCsvRequirements.requiredIdentityAlternatives).toEqual([["name"], ["scryfall_id"]]);
  });

  it("accepts the minimal name format and preserves quoted CSV text", () => {
    const preview = parseGenericCollectionCsv('quantity,name\r\n2,"Fixture, the ""Quoted"" Card"\r\n');
    expect(preview).toMatchObject({
      state: "ready",
      totalQuantity: 2,
      rows: [
        {
          rowNumber: 2,
          state: "ready",
          value: { quantity: 2, name: 'Fixture, the "Quoted" Card' },
        },
      ],
    });
  });

  it("accepts an exact printing ID without a name and normalizes common headers", () => {
    const preview = parseGenericCollectionCsv(
      "\uFEFFQuantity,Scryfall ID,Finish,Language\n1,20000000-0000-4000-8000-000000000001,normal,EN\n",
    );
    expect(preview).toMatchObject({
      state: "ready",
      normalizedHeaders: ["quantity", "scryfall_id", "finish", "language"],
      rows: [
        {
          value: {
            quantity: 1,
            scryfallId: "20000000-0000-4000-8000-000000000001",
            finish: "nonfoil",
            language: "en",
          },
        },
      ],
    });
  });

  it("reports missing headers and invalid rows instead of discarding them", () => {
    const missingHeader = parseGenericCollectionCsv("location\nBinder\n");
    expect(missingHeader.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-quantity-header" }),
        expect.objectContaining({ code: "missing-identity-header" }),
      ]),
    );

    const invalidRows = parseGenericCollectionCsv("quantity,name,scryfall_id\n0,,not-a-uuid\n1,,\n");
    expect(invalidRows).toMatchObject({
      state: "invalid",
      totalQuantity: 0,
      rows: [
        {
          state: "invalid",
          issues: expect.arrayContaining([
            expect.objectContaining({ code: "invalid-quantity" }),
            expect.objectContaining({ code: "invalid-scryfall-id" }),
          ]),
        },
        { state: "invalid", issues: expect.arrayContaining([expect.objectContaining({ code: "missing-identity" })]) },
      ],
    });
  });

  it("maps known condition labels and codes, ignoring case and separators, while keeping unknown text", () => {
    const cases: Array<[string, string | undefined]> = [
      ["mint", "mint"],
      ["Mint", "mint"],
      ["M", "mint"],
      ["MT", "mint"],
      ["m_t", "mint"],
      ["near mint", "near_mint"],
      ["Near Mint", "near_mint"],
      ["NEAR-MINT", "near_mint"],
      ["near_mint", "near_mint"],
      ["NM", "near_mint"],
      ["excellent", "excellent"],
      ["EX", "excellent"],
      ["good", "good"],
      ["GD", "good"],
      ["lightly played", "lightly_played"],
      ["Lightly-Played", "lightly_played"],
      ["LP", "lightly_played"],
      ["played", "played"],
      ["PL", "played"],
      ["poor", "poor"],
      ["PO", "poor"],
      ["shiny", "shiny"],
      ["Shiny", "Shiny"],
      ["MP", "MP"],
      ["HP", "HP"],
      ["", undefined],
    ];
    const csv =
      "quantity,name,condition\n" + cases.map(([label]) => `1,Fixture Card${label ? `,${label}` : ","}\n`).join("");
    const preview = parseGenericCollectionCsv(csv);
    expect(preview.rows.map((row) => row.value?.condition)).toEqual(cases.map(([, expected]) => expected));
    expect(preview.rows.map((row) => row.raw.condition)).toEqual(cases.map(([label]) => label));
  });

  it("retains unknown columns and flags them for review", () => {
    const preview = parseGenericCollectionCsv("quantity,name,my_notes\n1,Fixture Card,Keep this note\n");
    expect(preview).toMatchObject({
      state: "needs-review",
      rows: [{ raw: { quantity: "1", name: "Fixture Card", my_notes: "Keep this note" } }],
      issues: [expect.objectContaining({ code: "unknown-column", severity: "warning" })],
    });
  });

  it("supports multiline quoted fields and rejects broken CSV syntax", () => {
    const multiline = parseGenericCollectionCsv('quantity,name,location\n1,"Fixture\nCard",Binder\n');
    expect(multiline.rows[0]).toMatchObject({
      rowNumber: 2,
      value: { name: "Fixture\nCard" },
    });
    expect(parseGenericCollectionCsv('quantity,name\n1,"Broken\n')).toMatchObject({
      state: "invalid",
      issues: [expect.objectContaining({ code: "malformed-csv" })],
    });
  });
});
