import { describe, expect, it } from "vitest";
import { sealCatalogStamp, unsealCatalogStamp } from "./catalog-stamp-seal.js";

describe.skipIf(process.platform !== "win32")("catalog stamp seal", () => {
  it("rejects changed protected bytes and unsealed text", () => {
    const sealed = sealCatalogStamp('{"key":"verified"}');
    expect(unsealCatalogStamp(sealed)).toBe('{"key":"verified"}');
    const bytes = Buffer.from(sealed, "base64");
    bytes[Math.floor(bytes.length / 2)] ^= 1;
    expect(() => unsealCatalogStamp(bytes.toString("base64"))).toThrow();
    expect(() => unsealCatalogStamp("not a sealed marker")).toThrow();
    expect(() => unsealCatalogStamp("")).toThrow();
  });
});
