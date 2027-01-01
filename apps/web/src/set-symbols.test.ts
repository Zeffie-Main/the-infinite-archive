import { describe, expect, it, vi } from "vitest";
import { preloadSetSymbols, setSymbolStatus, setSymbolUrl } from "./set-symbols.js";

class FakeImage {
  static created: FakeImage[] = [];
  src = "";
  naturalWidth = 0;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeImage.created.push(this);
  }
  static reset() {
    FakeImage.created = [];
  }
}

describe("printing set symbols", () => {
  it("uses The List icon without changing the original-set printing", () => {
    expect(setSymbolUrl("PLST")).toBe("/api/set-symbols/plst");
    expect(setSymbolUrl("CMR")).toBe("/api/set-symbols/cmr");
  });

  it("preserves verified promo aliases and unknown set fallbacks", () => {
    expect(setSymbolUrl("pcmr")).toBe("/api/set-symbols/pcmr");
    expect(setSymbolUrl("unknown-set")).toBe("/api/set-symbols/unknown-set");
  });

  it("preloads a missing set code once and never again after it is known missing", () => {
    FakeImage.reset();
    vi.stubGlobal("Image", FakeImage);
    try {
      preloadSetSymbols(["miss13"]);
      expect(FakeImage.created).toHaveLength(1);
      expect(FakeImage.created[0]!.src).toBe("/api/set-symbols/miss13");

      // The route answers 204 for a missing symbol, which fails the image load.
      FakeImage.created[0]!.onerror?.();
      expect(setSymbolStatus("miss13")).toBe("failed");

      preloadSetSymbols(["miss13"]);
      expect(FakeImage.created).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("requests a successful symbol once and remembers it loaded", () => {
    FakeImage.reset();
    vi.stubGlobal("Image", FakeImage);
    try {
      preloadSetSymbols(["ok13"]);
      expect(FakeImage.created).toHaveLength(1);

      // A second open while the first request is in flight stays on that request.
      preloadSetSymbols(["ok13"]);
      expect(FakeImage.created).toHaveLength(1);

      FakeImage.created[0]!.naturalWidth = 24;
      FakeImage.created[0]!.onload?.();
      expect(setSymbolStatus("ok13")).toBe("loaded");

      preloadSetSymbols(["ok13"]);
      expect(FakeImage.created).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
