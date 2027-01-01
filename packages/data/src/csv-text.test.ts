import { describe, expect, it } from "vitest";
import { parseGenericCollectionCsv } from "./collection-csv.js";
import { CSV_TEXT_ENCODING, encodeCsvText } from "./csv-text.js";

describe("spreadsheet-safe collection text", () => {
  it.each(["+2 Fixture", "=1+1", "-1", "@example", "'Literal", "  =1", "\t=1"])("escapes %j and decodes only explicitly marked exports", value => {
    const encoded = encodeCsvText(value);
    expect(encoded.startsWith("'")).toBe(true);
    const result = parseGenericCollectionCsv(`quantity,name,text_encoding\n1,${encoded},${CSV_TEXT_ENCODING}\n`);
    expect(result.rows[0]?.value?.name).toBe(value.trim());
    expect(result.rows[0]?.raw.name).toBe(encoded);
    const unmarked = parseGenericCollectionCsv(`quantity,name\n1,${encoded}\n`);
    expect(unmarked.rows[0]?.value?.name).toBe(encoded);
  });

  it("rejects an unrecognized encoding instead of changing names", () => {
    const result = parseGenericCollectionCsv("quantity,name,text_encoding\n1,Fixture,unknown\n");
    expect(result.state).toBe("invalid");
    expect(result.issues[0]?.code).toBe("invalid-text-encoding");
  });
});
