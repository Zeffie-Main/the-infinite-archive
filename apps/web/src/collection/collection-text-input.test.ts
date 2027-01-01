import { afterEach, describe, expect, it, vi } from "vitest";
import { collectionTextLineNumbers, collectionTextToCsv } from "./collection-text-input.js";

const MAX_TEXT_BYTES = 25 * 1024 * 1024;

afterEach(() => vi.restoreAllMocks());

describe("collection text input adapter", () => {
  it("keeps name-only quantities, default output bytes, source order and duplicate rows unchanged", () => {
    const result = collectionTextToCsv(
      "  Sol Ring  \r\n\n2 Arbor Elf\n2x  Llanowar Elves \n1 Cultivate\nCultivate\n2 Arbor Elf\n",
    );

    expect(result).toBe(
      [
        "quantity,name",
        "1,Sol Ring",
        "2,Arbor Elf",
        "2,Llanowar Elves",
        "1,Cultivate",
        "1,Cultivate",
        "2,Arbor Elf",
        "",
      ].join("\n"),
    );
  });

  it("converts the supported deck-text printing suffix to generic set and collector columns", () => {
    const result = collectionTextToCsv(
      ["2 Arbor Elf (M21) 123a", "1 Sol Ring (C21) 001", "1 Fixture (TST) 002a *F*"].join("\n"),
    );

    expect(result).toBe(
      [
        "quantity,name,set_code,collector_number,finish",
        "2,Arbor Elf,m21,123a,",
        "1,Sol Ring,c21,001,",
        "1,Fixture,tst,002a,foil",
        "",
      ].join("\n"),
    );
  });

  it("emits an explicit foil finish without inventing printing or language details", () => {
    expect(collectionTextToCsv("2 Llanowar Elves *F*")).toBe(
      ["quantity,name,finish", "2,Llanowar Elves,foil", ""].join("\n"),
    );
  });

  it("reads a trailing *E* as etched, case-insensitively, alongside *F* and plain lines", () => {
    expect(
      collectionTextToCsv(
        ["1 Swords to Plowshares (STA) 10 *E*", "2 Llanowar Elves *e*", "1 Fixture (TST) 002a *F*", "1 Sol Ring"].join(
          "\n",
        ),
      ),
    ).toBe(
      [
        "quantity,name,set_code,collector_number,finish",
        "1,Swords to Plowshares,sta,10,etched",
        "2,Llanowar Elves,,,etched",
        "1,Fixture,tst,002a,foil",
        "1,Sol Ring,,,",
        "",
      ].join("\n"),
    );
  });

  it("preserves Unicode names, Unicode collector numbers and duplicate lots with explicit printings", () => {
    const result = collectionTextToCsv(
      [
        "1 フィクスチャーの夜明け (tst) 123★",
        "2 フィクスチャーの夜明け",
        "2 フィクスチャーの夜明け",
        "1 Erase (Not the Urza's Legacy One)",
      ].join("\n"),
    );

    expect(result).toBe(
      [
        "quantity,name,set_code,collector_number",
        "1,フィクスチャーの夜明け,tst,123★",
        "2,フィクスチャーの夜明け,,",
        "2,フィクスチャーの夜明け,,",
        "1,Erase (Not the Urza's Legacy One),,",
        "",
      ].join("\n"),
    );
  });

  it("keeps trailing parentheticals without a collector as the full literal name without a default printing", () => {
    const result = collectionTextToCsv(
      [
        "Hazmat Suit (Used)",
        "2 Hazmat Suit (Used)",
        "3 Sol Ring (C21)",
        "1 Sol Ring (C21) 001 (Foil)",
        "2 Fixture (TST)",
      ].join("\n"),
    );

    expect(result).toBe(
      [
        "quantity,name",
        "1,Hazmat Suit (Used)",
        "2,Hazmat Suit (Used)",
        "3,Sol Ring (C21)",
        "1,Sol Ring (C21) 001 (Foil)",
        "2,Fixture (TST)",
        "",
      ].join("\n"),
    );
  });

  it("extracts only the complete outer selector and preserves a parenthetical card name", () => {
    expect(collectionTextToCsv("1 Hazmat Suit (Used) (UST) 057")).toBe(
      ["quantity,name,set_code,collector_number", "1,Hazmat Suit (Used),ust,057", ""].join("\n"),
    );
  });

  it("keeps the quantity prefix separate from numeric and punctuation-leading card names", () => {
    expect(collectionTextToCsv("1 8.5 Tails\n1 1996 World Champion")).toBe(
      ["quantity,name", "1,8.5 Tails", "1,1996 World Champion", ""].join("\n"),
    );
  });

  it("escapes commas and double quotes with standard CSV quoting", () => {
    const result = collectionTextToCsv(
      ['Arcane Signet, "Foil"', '2x A "quoted" name', '3 Both, "quoted"', "1 フィクスチャーの夜明け"].join("\n"),
    );

    expect(result).toBe(
      [
        "quantity,name",
        '1,"Arcane Signet, ""Foil"""',
        '2,"A ""quoted"" name"',
        '3,"Both, ""quoted"""',
        "1,フィクスチャーの夜明け",
        "",
      ].join("\n"),
    );
  });

  it.each([
    ["zero", "0 Arbor Elf"],
    ["negative", "-1 Arbor Elf"],
    ["fraction", "1.5 Arbor Elf"],
    ["overflow", "9007199254740992 Arbor Elf"],
    ["quantity-only", "2"],
    ["x-quantity-only", "2x"],
    ["missing separator", "2xArbor Elf"],
  ])("rejects a %s quantity on its source line instead of dropping the row", (_label, badLine) => {
    expect(() => collectionTextToCsv(`Sol Ring\n\n${badLine}`)).toThrow(/line 3/i);
  });

  it.each([
    ["invalid set code", "2 Sol Ring (BAD SET) 001", /set code/i],
    ["unsupported finish marker", "2 Sol Ring (C21) 001 *X*", /finish marker/i],
    ["misplaced foil marker", "2 Sol Ring *F* (C21) 001", /finish marker/i],
    ["unsupported bracket qualifier", "2 Sol Ring [C21] 001", /printing qualifier/i],
    ["collector without set", "2 Sol Ring #001", /printing qualifier/i],
  ])("refuses a malformed or unknown qualifier: %s", (_label, badLine, message) => {
    expect(() => collectionTextToCsv(badLine)).toThrow(message);
  });

  it("rejects empty and NUL-containing input", () => {
    expect(() => collectionTextToCsv("")).toThrow(/at least one card name/i);
    expect(() => collectionTextToCsv(" \r\n\t\n ")).toThrow(/at least one card name/i);
    expect(() => collectionTextToCsv("Sol Ring\u0000")).toThrow(/NUL/i);
  });

  it("checks the exact 25 MiB UTF-8 boundary without a giant fixture", () => {
    const encode = vi.spyOn(TextEncoder.prototype, "encode").mockReturnValue({
      length: MAX_TEXT_BYTES,
    } as unknown as ReturnType<TextEncoder["encode"]>);

    expect(collectionTextToCsv("Sol Ring")).toBe("quantity,name\n1,Sol Ring\n");
    expect(encode).toHaveBeenCalledWith("Sol Ring");

    encode.mockReturnValue({ length: MAX_TEXT_BYTES + 1 } as unknown as ReturnType<TextEncoder["encode"]>);
    expect(() => collectionTextToCsv("Sol Ring")).toThrow(/25 MiB/i);
  });
});

describe("collection text line numbers", () => {
  it("numbers a single nonblank line as line 1", () => {
    expect(collectionTextLineNumbers("1 Nonexistent")).toEqual([1]);
  });

  it("skips blank and whitespace-only lines with the same split and trim rule as the CSV conversion", () => {
    expect(collectionTextLineNumbers("Sol Ring\n\n  \n1 Nonexistent\r\n2 Island")).toEqual([1, 4, 5]);
  });
});
