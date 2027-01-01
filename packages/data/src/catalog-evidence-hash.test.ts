import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { catalogEvidenceSha256 } from "./catalog-evidence-hash.js";

describe("streamed catalog evidence hashing", () => {
  it("preserves JSON byte identity including nesting, escapes, ordering and sparse values", () => {
    for (const value of [null, true, 0, -0, NaN, Infinity, "é\n\"\\", [], {},
      { b: [1, undefined, , null], a: { "\"": "😀", omitted: undefined }, "2": "numeric key" },
      Array.from({length: 30_000}, (_, index) => ({family: "printing", key: [`printing-${index}`], references: [{table: "catalog_printing_identities", rowKey: [`printing-${index}`]}]}))]) {
      expect(catalogEvidenceSha256(value)).toBe(createHash("sha256").update(JSON.stringify(value)).digest("hex"));
    }
  });
  it("rejects cyclic, unsupported and non-plain evidence", () => {
    const cyclic: {self?: object} = {}; cyclic.self = cyclic;
    for (const value of [cyclic, undefined, 1n, new Date(), new Map()]) expect(() => catalogEvidenceSha256(value)).toThrow();
    expect(() => catalogEvidenceSha256({number: 1n})).toThrow();
  });
});
