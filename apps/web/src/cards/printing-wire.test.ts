import { describe, expect, it } from "vitest";
import { requireBrowserResult } from "./printing-wire.js";

const face = {
  faceIndex: 0,
  oracleText: { state: "known", value: "Oracle text" },
  printedText: { state: "known", value: "Printed text" },
  flavorText: { state: "known", value: "Flavor text" },
  oracleSource: { state: "known", value: "90000000-0000-4000-8000-000000000001" },
  printingSource: { state: "known", value: "90000000-0000-4000-8000-000000000001" },
};

describe("printing-browser text wire", () => {
  it("accepts the validated projection without discarding the browser envelope", () => {
    const result = requireBrowserResult({
      state: "resolved",
      card: { canonicalName: "Fixture" },
      variants: [{ printingId: "fixture", textFaces: [face] }],
      coverage: { totalPrintings: 1 },
    });
    expect(result.card.canonicalName).toBe("Fixture");
    expect(result.variants[0]?.textFaces[0]?.printedText).toEqual({ state: "known", value: "Printed text" });
  });

  it("rejects missing or malformed text faces rather than casting them into UI facts", () => {
    expect(() => requireBrowserResult({ state: "resolved", variants: [{ printingId: "fixture", textFaces: [] }] })).toThrow(/invalid/i);
    expect(() => requireBrowserResult({ state: "resolved", variants: [{ printingId: "fixture", textFaces: [{ ...face, faceIndex: -1 }] }] })).toThrow(/invalid/i);
  });

  it("accepts a legacy pre-v7 projection whose missing facts are unresolved", () => {
    const legacyFace = {
      faceIndex: 0,
      oracleText: { state: "known", value: "Canonical Oracle text" },
      printedText: { state: "unknown", reason: "unresolved" },
      flavorText: { state: "unknown", reason: "unresolved" },
      oracleSource: { state: "known", value: "90000000-0000-4000-8000-000000000001" },
      printingSource: { state: "unknown", reason: "unresolved" },
    };
    const result = requireBrowserResult({
      state: "resolved",
      card: { canonicalName: "Legacy Fixture" },
      variants: [{ printingId: "legacy", textFaces: [legacyFace] }],
      coverage: { totalPrintings: 1 },
    });
    expect(result.variants[0]?.textFaces[0]?.flavorText).toEqual({ state: "unknown", reason: "unresolved" });
    expect(result.variants[0]?.textFaces[0]?.printingSource).toEqual({ state: "unknown", reason: "unresolved" });
  });
});
