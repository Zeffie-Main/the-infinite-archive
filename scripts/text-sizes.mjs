// Text sizes come from the --text-* scale in apps/web/src/styles.css (#2258).
// The most fixed rem/px sizes each stylesheet may hold: card-picture text, mana symbols, badges and icon glyphs only.
export const fixedTextSizeLimits = {
  "apps/web/src/cards/card-view.css": 5,
  "apps/web/src/chat/chat.css": 1,
  "apps/web/src/collection/binder-box-menu.css": 2,
  "apps/web/src/collection/binder-dialog.css": 2,
  "apps/web/src/collection/collection-import-panel.css": 1,
  "apps/web/src/collection/collection-lot-correction-dialog.css": 2,
  "apps/web/src/collection/collection-overview-menu.css": 1,
  "apps/web/src/collection/collection-overview-status.css": 1,
  "apps/web/src/decks/build/build-search.css": 1,
  "apps/web/src/decks/build/build-tutorial.css": 1,
  "apps/web/src/decks/build/build.css": 1,
  "apps/web/src/decks/build/playtest/playtest.css": 4,
  "apps/web/src/decks/card-stack.css": 3,
  "apps/web/src/decks/deck-box-menu.css": 1,
  "apps/web/src/decks/precon-explore.css": 1,
  "apps/web/src/shared/missing-picture.css": 1,
  "apps/web/src/shared/sheet.css": 1,
  "apps/web/src/styles.css": 34,
};

const fixedSize = /^(\d*\.?\d+)(rem|px)$/i;
const fontToken = /(clamp\(|calc\(|var\(|inherit|\b\d*\.?\d+(?:rem|px|em)\b)/i;

function maskIgnoredCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, " "))
    .replace(/url\(\s*(["']?)data:[\s\S]*?\1\s*\)/gi, (match) => match.replace(/[^\r\n]/g, " "));
}

/** Fixed rem/px font sizes in a stylesheet outside the --text-* tokens. */
export function findFixedFontSizes(css) {
  const masked = maskIgnoredCss(css);
  const violations = [];
  for (const match of masked.matchAll(/(?<![\w-])(font-size|font)\s*:\s*([^;{}]+)/gi)) {
    const prop = match[1].toLowerCase();
    const value = match[2];
    let literal = "";
    if (prop === "font-size") {
      const trimmed = value.trim().replace(/\s*!important\s*$/i, "");
      if (!fixedSize.test(trimmed)) continue;
      literal = trimmed;
    } else {
      const token = fontToken.exec(value);
      if (!token || !fixedSize.test(token[0])) continue;
      literal = token[0];
    }
    const valueStart = match.index + match[0].length - value.length;
    const at = valueStart + value.indexOf(literal);
    violations.push({ line: masked.slice(0, at).split("\n").length, literal, prop });
  }
  return violations;
}
