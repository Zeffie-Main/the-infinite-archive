// Bundled Scryfall card-symbol SVGs shared by Cards, Collection, and Decks.
// The source, fetch date, and per-file hashes are in
// apps/web/public/assets/mana/symbols/manifest.json; the README beside it
// records the source and fan-content boundary. Symbols are presentation only — they never
// change sourced color-identity or mana-cost data or imply Commander legality.
import { MANA_SYMBOL_BUNDLE } from "./mana-symbol-bundle.js";

export type ManaColor = "W" | "U" | "B" | "R" | "G" | "C";

export const MANA_ORDER: ManaColor[] = ["W", "U", "B", "R", "G", "C"];

export const MANA_COLOR_NAMES: Record<ManaColor, string> = {
  W: "White",
  U: "Blue",
  B: "Black",
  R: "Red",
  G: "Green",
  C: "Colorless",
};

export function manaSymbolAsset(symbol: string) {
  const key = /^\{.+\}$/.test(symbol) ? symbol.toUpperCase() : `{${symbol.toUpperCase()}}`;
  return Object.hasOwn(MANA_SYMBOL_BUNDLE, key) ? MANA_SYMBOL_BUNDLE[key] : undefined;
}

export function manaSymbolSource(color: ManaColor): string {
  const asset = manaSymbolAsset(color);
  if (!asset) throw new Error(`Bundled mana symbol missing for ${color}.`);
  return `/assets/mana/symbols/${asset.file}`;
}

export function orderedIdentityColors(colors: Array<ManaColor>): Array<ManaColor> {
  return MANA_ORDER.filter((color) => colors.includes(color));
}

export function colorIdentityLabel(mode: "exact" | "at-most" | "including", colors: Array<ManaColor>): string {
  return `color:${mode} ${
    orderedIdentityColors(colors)
      .map((color) => MANA_COLOR_NAMES[color])
      .join(", ") || "colorless"
  }`;
}

export function ManaSymbol({ color, size = 19 }: { color: ManaColor; size?: number }) {
  return <img className="mana-symbol" src={manaSymbolSource(color)} alt="" width={size} height={size} />;
}

function manaCostTokens(cost: string): Array<string> {
  return cost.match(/\{[^}]+\}|\/\//g) ?? [];
}

export function manaCostLabel(cost: string): string {
  const tokens = manaCostTokens(cost);
  if (!tokens.length) return "No mana cost";
  const spoken = tokens.map((token) => {
    if (token === "//") return "//";
    return manaSymbolAsset(token.slice(1, -1))?.english ?? token;
  });
  return `Mana cost ${cost}: ${spoken.join("; ")}`;
}

const GLYPH_SYMBOLS = new Set(["{E}", "{TK}", "{P}", "{CHAOS}", "{PW}", "{A}", "{D}"]);

// One shared mana-cost renderer. Bundled same-origin SVGs keep it offline; an
// unrecognized token stays visible as its raw text instead of guessing an icon.
export function ManaCost({ cost }: { cost: string }) {
  const tokens = manaCostTokens(cost);
  if (!tokens.length) return <span className="deck-cost-unknown" role="img" aria-label="No mana cost" />;
  return (
    <span className="deck-mana-cost" role="img" aria-label={manaCostLabel(cost)}>
      {tokens.map((token, index) => {
        if (token === "//")
          return (
            <span key={`${token}-${index}`} className="deck-cost-divider" aria-hidden="true">
              //
            </span>
          );
        const asset = manaSymbolAsset(token.slice(1, -1));
        return asset ? (
          <img
            key={`${token}-${index}`}
            className="mana-symbol"
            src={`/assets/mana/symbols/${asset.file}`}
            alt=""
            height={16}
          />
        ) : (
          <span key={`${token}-${index}`} className="mana-cost-token" aria-hidden="true">
            {token}
          </span>
        );
      })}
    </span>
  );
}

/** Rules text with its bundled symbols drawn inline. An unrecognized token stays raw text. */
export function SymbolText({ text }: { text: string }) {
  return text.split(/(\{[^{}]+\})/).map((part, index) => {
    const asset = index % 2 ? manaSymbolAsset(part) : undefined;
    const glyph = asset && GLYPH_SYMBOLS.has(part.toUpperCase());
    return asset ? (
      <img
        key={index}
        className={`mana-symbol mana-symbol--inline${glyph ? " mana-symbol--glyph" : ""}`}
        src={`/assets/mana/symbols/${asset.file}`}
        alt={asset.english}
      />
    ) : (
      part
    );
  });
}
