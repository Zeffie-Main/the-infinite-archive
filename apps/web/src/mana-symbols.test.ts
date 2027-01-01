import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  colorIdentityLabel,
  MANA_COLOR_NAMES,
  MANA_ORDER,
  ManaCost,
  manaCostLabel,
  manaSymbolAsset,
  manaSymbolSource,
  orderedIdentityColors,
  SymbolText,
} from "./mana-symbols.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("rules text symbols", () => {
  // React puts image preload hints before the markup; only the markup matters here.
  const html = (text: string) => renderToStaticMarkup(createElement(SymbolText, { text })).replace(/<link[^>]*>/gu, "");
  it("draws tap, untap and mana inline, each with its spoken name", () => {
    expect(html("{T}: Add {C}. {Q}")).toBe(
      '<img class="mana-symbol mana-symbol--inline" src="/assets/mana/symbols/T.svg" alt="tap this permanent"/>: Add ' +
        '<img class="mana-symbol mana-symbol--inline" src="/assets/mana/symbols/C.svg" alt="one colorless mana"/>. ' +
        '<img class="mana-symbol mana-symbol--inline" src="/assets/mana/symbols/Q.svg" alt="untap this permanent"/>',
    );
  });
  it("keeps unknown tokens and plain text as written", () => {
    expect(html("Pay {NOPE}, then draw.\nEnd {")).toBe("Pay {NOPE}, then draw.\nEnd {");
  });
  it("draws energy and tickets with spoken names and the glyph class, without marking tap", () => {
    expect(html("{E} and {TK}")).toBe(
      '<img class="mana-symbol mana-symbol--inline mana-symbol--glyph" src="/assets/mana/symbols/E.svg" alt="an energy counter"/> and ' +
        '<img class="mana-symbol mana-symbol--inline mana-symbol--glyph" src="/assets/mana/symbols/TK.svg" alt="a ticket counter"/>',
    );
    expect(html("{T}")).not.toContain("mana-symbol--glyph");
  });
});

describe("mana symbol helpers", () => {
  it("maps every color to its exact bundled asset path, never a remote source", () => {
    for (const color of MANA_ORDER) {
      expect(manaSymbolSource(color)).toBe(`/assets/mana/symbols/${manaSymbolAsset(color)!.file}`);
      expect(manaSymbolSource(color)).toMatch(/^\/assets\/mana\/symbols\/[A-Za-z0-9_.-]+\.svg$/);
      expect(manaSymbolSource(color)).not.toMatch(/^https?:/);
    }
    expect(manaSymbolAsset("W")?.file).toBe("W.svg");
    expect(manaSymbolAsset("G/U")?.file).toBe("GU.svg");
    expect(manaSymbolAsset("2/W")?.file).toBe("2W.svg");
    expect(manaSymbolAsset("NOT-A-SYMBOL")).toBeUndefined();
  });

  it("names all six colors for accessible labels", () => {
    expect(MANA_COLOR_NAMES).toEqual({
      W: "White",
      U: "Blue",
      B: "Black",
      R: "Red",
      G: "Green",
      C: "Colorless",
    });
  });

  it("orders identity colors in WUBRG order regardless of selection order", () => {
    expect(orderedIdentityColors(["U", "R", "W", "G", "B"])).toEqual(["W", "U", "B", "R", "G"]);
    expect(orderedIdentityColors(["G"])).toEqual(["G"]);
    expect(orderedIdentityColors([])).toEqual([]);
  });

  it("labels color-identity filters with full color names and an explicit colorless state", () => {
    expect(colorIdentityLabel("including", ["U", "W"])).toBe("color:including White, Blue");
    expect(colorIdentityLabel("exact", [])).toBe("color:exact colorless");
    expect(colorIdentityLabel("at-most", ["G", "B", "R", "U", "W"])).toBe(
      "color:at-most White, Blue, Black, Red, Green",
    );
  });

  it("spells out a known mana cost for assistive tech", () => {
    expect(manaCostLabel("{2}{W}{U}")).toBe("Mana cost {2}{W}{U}: two generic mana; one white mana; one blue mana");
    expect(manaCostLabel("{W/U}{W/P}")).toBe(
      "Mana cost {W/U}{W/P}: one white or blue mana; one white mana or two life",
    );
  });

  it("keeps an unknown mana symbol explicit as raw text", () => {
    expect(manaCostLabel("{FOO}")).toBe("Mana cost {FOO}: {FOO}");
    const html = renderToStaticMarkup(createElement(ManaCost, { cost: "{2}{FOO}" }));
    expect(html).toContain('aria-label="Mana cost {2}{FOO}: two generic mana; {FOO}"');
    expect(html).toContain('src="/assets/mana/symbols/2.svg"');
    expect(html).toContain(">{FOO}</span>");
  });

  it("does not treat inherited object members as mana symbols", () => {
    for (const symbol of ["toString", "constructor", "__proto__"]) {
      expect(manaSymbolAsset(symbol)).toBeUndefined();
      const html = renderToStaticMarkup(createElement(ManaCost, { cost: `{${symbol}}` }));
      expect(html).toContain(`>{${symbol}}</span>`);
      expect(html).not.toContain("undefined");
    }
  });

  it("keeps each symbol's own aspect ratio", () => {
    const html = renderToStaticMarkup(createElement(ManaCost, { cost: "{1000000}" }));
    expect(html).toContain('src="/assets/mana/symbols/1000000.svg"');
    expect(html).toContain('height="16"');
    expect(html).not.toMatch(/width="16"/);
    const svg = readFileSync(new URL("../public/assets/mana/symbols/1000000.svg", import.meta.url), "utf8");
    const viewBox =
      svg
        .match(/viewBox="([^"]+)"/)?.[1]
        ?.split(/\s+/)
        .map(Number) ?? [];
    expect(viewBox).toHaveLength(4);
    expect(viewBox[2]).not.toBe(viewBox[3]);
  });

  it("renders every known symbol from a bundled same-origin file without fetching", () => {
    const fetch = vi.fn(() => {
      throw new Error("Network access is disabled in this test.");
    });
    vi.stubGlobal("fetch", fetch);
    const html = renderToStaticMarkup(createElement(ManaCost, { cost: "{2}{W}{U}" }));
    expect(fetch).not.toHaveBeenCalled();
    expect(html).toContain('src="/assets/mana/symbols/2.svg"');
    expect(html).toContain('src="/assets/mana/symbols/W.svg"');
    expect(html).toContain('src="/assets/mana/symbols/U.svg"');
    expect(html).not.toMatch(/src="https?:/);
  });
});
