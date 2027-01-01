// Interface icons are drawn by apps/web/src/shared/icons.tsx (#2259): typed icon glyphs fail.
export const iconGlyphs = /[⌕＋⋮✎⚠◇▤✦✓×✕☰▾▴⊘↶↷⇄‹›]/g;
const glyphByCodePoint = new Map([..."⌕＋⋮✎⚠◇▤✦✓×✕☰▾▴⊘↶↷⇄‹›"].map((char) => [char.codePointAt(0).toString(16), char]));

function maskComments(source, file) {
  let masked = source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, " "));
  if (!file.endsWith(".css")) {
    masked = masked.replace(/(^|[^:])\/\/[^\r\n]*/g, (match) => match.replace(/[^\r\n]/g, " "));
  }
  return masked;
}

/** True for `×` used as the quantity sign ("2 × Sol Ring", "×3", "×{quantity}"), never as a button glyph. */
function isQuantityTimes(source, index) {
  const before = source.slice(Math.max(0, index - 24), index);
  const after = source.slice(index + 1, index + 25);
  return /[\d}]\s*$/.test(before) || /^\s*(?:[\d{$}])/.test(after);
}

/** Typed icon glyphs in a web source file, outside comments and quantity text. */
export function findIconGlyphs(source, file = "") {
  const masked = maskComments(source, file);
  const violations = [];
  const lineOf = (index) => masked.slice(0, index).split("\n").length;
  for (const match of masked.matchAll(iconGlyphs)) {
    const index = match.index;
    const char = match[0];
    if (char === "×" && isQuantityTimes(masked, index)) continue;
    violations.push({ file, line: lineOf(index), char });
  }
  const escaped = file.endsWith(".css") ? /\\([0-9a-fA-F]{4})/g : /\\u\{?([0-9a-fA-F]{4})\}?/g;
  for (const match of masked.matchAll(escaped)) {
    const char = glyphByCodePoint.get(Number.parseInt(match[1], 16).toString(16));
    if (char) violations.push({ file, line: lineOf(match.index), char });
  }
  if (file.endsWith(".tsx")) {
    const lines = masked.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*[+−]\s*$/.test(line)) {
        violations.push({ file, line: i + 1, char: line.trim() });
      }
      for (const match of line.matchAll(/>\s*([+−])\s*</g)) {
        violations.push({ file, line: i + 1, char: match[1] });
      }
    }
  }
  return violations.sort((a, b) => a.line - b.line);
}
