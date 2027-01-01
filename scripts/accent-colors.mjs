// Gold is an accent colour token (#1348): CSS may only use var(--accent*) outside these exceptions.
export const accentLiteralAllowList = [
  // Card finish/foil gradient art (styles.css .finish-effect--etched).
  "apps/web/src/styles.css:#6b5938",
  "apps/web/src/styles.css:#e1c88c",
  "apps/web/src/styles.css:#d1a75e",
  "apps/web/src/styles.css:#56472f",
  "apps/web/src/styles.css:rgba(203, 166, 96, 0.22)",
  // Rarity colour (styles.css .set-icon--rare --set-rarity).
  "apps/web/src/styles.css:#d4af5f",
  // Offline status banner.
  "apps/web/src/styles.css:rgba(211, 162, 82, 0.28)",
  "apps/web/src/styles.css:rgba(115, 83, 33, 0.14)",
  "apps/web/src/styles.css:#e1be82",
  // Text on deck tile art picture.
  "apps/web/src/styles.css:#d1ad72",
  // Chart/type colour (.deck-stats-type--0).
  "apps/web/src/decks/deck-stats.css:#e3bd63",
  // Warning/import-result status colours.
  "apps/web/src/collection/collection-overview-status.css:rgb(199 156 88 / 30%)",
  "apps/web/src/collection/collection-overview-status.css:#c9b98f",
  "apps/web/src/collection/collection-overview-status.css:rgb(199 156 88 / 38%)",
  "apps/web/src/collection/collection-overview-status.css:#efd5a9",
  // Maintenance gear status/offline colours.
  "apps/web/src/maintenance/maintenance-gear.css:#c9b98f",
  "apps/web/src/maintenance/maintenance-gear.css:#d3a252",
  "apps/web/src/maintenance/maintenance-gear.css:rgb(211 162 82 / 14%)",
  // Safety warning colour.
  "apps/web/src/maintenance/settings-overlay.css:#e6c67a",
  // Quantity badge text/border over the card picture.
  "apps/web/src/decks/card-stack.css:#d7ad67",
  "apps/web/src/decks/card-stack.css:#ffda97",
  // Light theme root text and page colour, written on the root while body holds the light tokens.
  "apps/web/src/light-theme.css:#17181b",
  "apps/web/src/light-theme.css:#f5f6f7",
];

const colorLiteral = /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*[^)]*\)/g;

function parseHex(hex) {
  const h = hex.slice(1).toLowerCase();
  if (h.length === 3 || h.length === 4) {
    return {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16),
      a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
    };
  }
  if (h.length === 6 || h.length === 8) {
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  return null;
}

function parseRgb(body) {
  const part = body.replace(/,/g, " ").trim();
  let nums;
  let a = 1;
  if (part.includes("/")) {
    const [rgbPart, aPart] = part.split("/").map((value) => value.trim());
    nums = rgbPart.split(/\s+/);
    a = aPart.endsWith("%") ? parseFloat(aPart) / 100 : parseFloat(aPart);
  } else {
    nums = part.split(/\s+/).filter(Boolean);
    if (nums.length === 4) {
      a = parseFloat(nums[3]);
      nums = nums.slice(0, 3);
    }
  }
  if (nums.length !== 3) return null;
  const values = nums.map((value) => (value.endsWith("%") ? parseFloat(value) * 2.55 : parseFloat(value)));
  if (values.some((value) => Number.isNaN(value))) return null;
  return { r: values[0], g: values[1], b: values[2], a };
}

/** True for a gold literal: HSV hue 34..46 degrees and saturation >= 0.25. */
export function isGoldColor(literal) {
  const rgb = literal.startsWith("#") ? parseHex(literal) : parseRgb(literal.slice(literal.indexOf("(") + 1, -1));
  if (!rgb) return false;
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let hue = 0;
  if (delta !== 0) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  const saturation = max === 0 ? 0 : delta / max;
  return hue >= 34 && hue <= 46 && saturation >= 0.25;
}

/** Gold literals in a CSS file outside the --accent* token definitions and the explicit allow-list. */
export function findGoldLiterals(css, file, allowList = []) {
  const allowed = new Set(allowList);
  const violations = [];
  const lines = css.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*--accent[\w-]*\s*:/.test(line)) continue;
    for (const match of line.matchAll(colorLiteral)) {
      const literal = match[0];
      if (!isGoldColor(literal)) continue;
      if (allowed.has(`${file}:${literal}`)) continue;
      violations.push({ file, line: i + 1, literal });
    }
  }
  return violations;
}

const neutralGreyTokens = [
  "0f",
  "15",
  "1a",
  "20",
  "25",
  "2c",
  "34",
  "3a",
  "4e",
  "58",
  "70",
  "7d",
  "8e",
  "99",
  "a9",
  "b3",
  "be",
  "c9",
  "d2",
  "dd",
  "e6",
  "ec",
  "f3",
].map((suffix) => ({ name: `--grey-${suffix}`, hex: `#${suffix}${suffix}${suffix}` }));
const warmGreyTokens = [
  ["a9", "#a9a69e"],
  ["b9", "#b9b6ae"],
  ["c9", "#c9c6be"],
  ["d9", "#d9d2c6"],
  ["e6", "#e6dfd3"],
  ["ef", "#efece4"],
].map(([suffix, hex]) => ({ name: `--warm-${suffix}`, hex }));

const linearChannel = (value) => ((value /= 255) <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);

function oklch(r, g, b) {
  const rl = linearChannel(r);
  const gl = linearChannel(g);
  const bl = linearChannel(b);
  const l = Math.cbrt(0.4122214708 * rl + 0.5363325363 * gl + 0.0514459161 * bl);
  const m = Math.cbrt(0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl);
  const s = Math.cbrt(0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(a, B), ((Math.atan2(B, a) * 180) / Math.PI + 360) % 360];
}

for (const token of [...neutralGreyTokens, ...warmGreyTokens]) {
  const rgb = parseHex(token.hex);
  token.lightness = oklch(rgb.r, rgb.g, rgb.b)[0];
}

function nearestGreyToken(lightness, chroma, hue) {
  const tokens = chroma < 0.008 || hue > 120 ? neutralGreyTokens : warmGreyTokens;
  let nearest = tokens[0];
  let distance = Math.abs(nearest.lightness - lightness);
  for (const token of tokens.slice(1)) {
    const next = Math.abs(token.lightness - lightness);
    if (next < distance) {
      nearest = token;
      distance = next;
    }
  }
  return { token: nearest.name, distance };
}

function maskIgnoredCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, " "))
    .replace(/url\(\s*(["']?)data:[\s\S]*?\1\s*\)/gi, (match) => match.replace(/[^\r\n]/g, " "));
}

// Light-theme preparation (#2131): panel tints, lines, shadows and white text come from tokens.
// The remaining fixed literals are only the ones that draw on a card picture, a scrim or finish art.
export const whiteAlphaLimits = {
  "apps/web/src/styles.css": 5,
};
export const shadowBlackLimits = {
  "apps/web/src/decks/build/playtest/playtest.css": 1,
  "apps/web/src/styles.css": 4,
};

const lineAt = (css, index) => css.slice(0, index).split("\n").length;

function isRgbLiteral(literal) {
  return literal.startsWith("rgb");
}

/** Fixed warm (#efece4) alpha colours anywhere: use rgb(from var(--warm-ef) r g b / A). */
export function findWarmAlphaLiterals(css) {
  const masked = maskIgnoredCss(css);
  const violations = [];
  for (const match of masked.matchAll(colorLiteral)) {
    const literal = match[0];
    if (!isRgbLiteral(literal)) continue;
    const rgb = parseRgb(literal.slice(literal.indexOf("(") + 1, -1));
    if (!rgb) continue;
    if (Math.round(rgb.r) === 239 && Math.round(rgb.g) === 236 && Math.round(rgb.b) === 228) {
      violations.push({ line: lineAt(masked, match.index), literal });
    }
  }
  return violations;
}

/** White alpha colours: use rgb(from var(--lift) r g b / A) outside the card-picture exceptions. */
export function findWhiteAlphaLiterals(css) {
  const masked = maskIgnoredCss(css);
  const violations = [];
  for (const match of masked.matchAll(colorLiteral)) {
    const literal = match[0];
    if (!/^rgba?\(\s*255[\s,]+255[\s,]+255\s*[/,]/.test(literal)) continue;
    const rgb = parseRgb(literal.slice(literal.indexOf("(") + 1, -1));
    if (!rgb) continue;
    if (Math.round(rgb.r) === 255 && Math.round(rgb.g) === 255 && Math.round(rgb.b) === 255) {
      violations.push({ line: lineAt(masked, match.index), literal });
    }
  }
  return violations;
}

const shadowDeclaration = /(?<![\w-])(box-shadow|filter)\s*:\s*([^;{}]*)/gi;
const blackKeyword = /\bblack\b/i;

/** Black in a box-shadow or filter drop-shadow: use rgb(from var(--shade) r g b / A). */
export function findShadowBlackLiterals(css) {
  const masked = maskIgnoredCss(css);
  const violations = [];
  for (const declaration of masked.matchAll(shadowDeclaration)) {
    const prop = declaration[1].toLowerCase();
    const value = declaration[2];
    if (prop === "filter" && !/drop-shadow/i.test(value)) continue;
    const valueStart = declaration.index + declaration[0].indexOf(value);
    for (const match of value.matchAll(colorLiteral)) {
      const literal = match[0];
      const rgb = literal.startsWith("#") ? parseHex(literal) : parseRgb(literal.slice(literal.indexOf("(") + 1, -1));
      if (rgb && Math.round(rgb.r) === 0 && Math.round(rgb.g) === 0 && Math.round(rgb.b) === 0) {
        violations.push({ line: lineAt(masked, valueStart + match.index), literal });
      }
    }
    if (blackKeyword.test(value)) {
      violations.push({ line: lineAt(masked, valueStart + value.search(blackKeyword)), literal: "black" });
    }
  }
  return violations;
}

/** True when a per-file violation count exceeds its documented exception limit. */
export function colorCountExceedsLimit(violations, file, limits) {
  return violations.length > (limits[file] ?? 0);
}

/** Fixed grey literals in a CSS file outside token definitions, ignored/allow-listed colours and off-ramp greys. */
export function findGreyLiterals(css, file, allowList = []) {
  const allowed = new Set(allowList);
  const violations = [];
  const lines = maskIgnoredCss(css).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const declarations = [...line.matchAll(/--[\w-]+\s*:\s*[^;}]*/g)].map((match) => [
      match.index,
      match.index + match[0].length,
    ]);
    for (const match of line.matchAll(colorLiteral)) {
      const literal = match[0];
      const start = match.index;
      if (declarations.some(([from, to]) => start >= from && start < to)) continue;
      if (allowed.has(`${file}:${literal}`)) continue;
      const isHex = literal.startsWith("#");
      const rgb = isHex ? parseHex(literal) : parseRgb(literal.slice(literal.indexOf("(") + 1, -1));
      if (!rgb) continue;
      const greyChannels = Math.abs(rgb.r - rgb.g) < 1e-6 && Math.abs(rgb.g - rgb.b) < 1e-6;
      if (greyChannels && (Math.abs(rgb.r) < 1e-6 || Math.abs(rgb.r - 255) < 1e-6)) continue;
      if (!isHex && !greyChannels) continue;
      const [lightness, chroma, hue] = oklch(rgb.r, rgb.g, rgb.b);
      if (isHex && chroma >= 0.022) continue;
      const { token, distance } = nearestGreyToken(lightness, chroma, hue);
      if (distance > 0.03) continue;
      violations.push({ file, line: i + 1, literal, token });
    }
  }
  return violations;
}
