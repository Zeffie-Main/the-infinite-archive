import { describe, expect, it } from "vitest";
import { carriedEmptyRestorePins } from "./catalog-production-reference-origins.js";

// Protects the live empty restore: an image pin, a dropped component or an uncopied source row
// would make the restore's origin insert fail (or dangle), so only fully copied source pins pass.
describe("carriedEmptyRestorePins", () => {
  it("keeps only source pins whose component and source row are both copied", () => {
    const pins = [
      { family: "source" as const, key: ["kept"], generationId: "refresh-a" },
      { family: "image" as const, key: ["kept", 0], generationId: "refresh-a" },
      { family: "source" as const, key: ["dropped-component"], generationId: "refresh-old" },
      { family: "source" as const, key: ["uncopied-source"], generationId: "refresh-a" },
    ];
    expect(
      carriedEmptyRestorePins(pins, new Set(["refresh-a", "legacy-baseline"]), new Set(["kept", "dropped-component"])),
    ).toEqual([pins[0]]);
  });
});
