import { test } from "node:test";
import assert from "node:assert/strict";
import { findIconGlyphs } from "./ui-icons.mjs";

test("typed icon glyphs fail while quantity text and comments pass", () => {
  const source = [
    'const close = <button aria-label="Close">×</button>;',
    'const mark = <span aria-hidden="true">⌕</span>;',
    'const status = <span>{checked ? "✓" : "⊘"}</span>;',
    "const label = `${card.quantity} × ${card.name}`;",
    'const badge = <strong className="collection-quantity">×{shownQuantity}</strong>;',
    'const copies = "3 ×3 ×{quantity}";',
    "// A ⋮ comment and a ✓ comment stay allowed.",
    "/* ⚠ block comment */",
    'const arrow = <span>{"\u22EE"}</span>;',
    'const escaped = "\\u2315";',
  ].join("\n");
  assert.deepEqual(
    findIconGlyphs(source, "apps/web/src/example.tsx").map(({ line, char }) => [line, char]),
    [
      [1, "×"],
      [2, "⌕"],
      [3, "✓"],
      [3, "⊘"],
      [9, "⋮"],
      [10, "⌕"],
    ],
  );
});

test("standalone plus and minus button glyphs fail in TSX", () => {
  const source = [
    '<button aria-label="Decrease">',
    "  −",
    "</button>",
    '<button><span aria-hidden="true">+</span></button>',
    "const sum = 2 + 3;",
    'const change = "+$1.00";',
  ].join("\n");
  assert.deepEqual(
    findIconGlyphs(source, "apps/web/src/example.tsx").map(({ line, char }) => [line, char]),
    [
      [2, "−"],
      [4, "+"],
    ],
  );
});

test("the deck kit build folder is reported too", () => {
  assert.deepEqual(
    findIconGlyphs(
      '<span aria-hidden="true">☰</span><span>✓ Staged</span>',
      "apps/web/src/decks/build/playtest.tsx",
    ).map(({ file, line, char }) => [file, line, char]),
    [
      ["apps/web/src/decks/build/playtest.tsx", 1, "☰"],
      ["apps/web/src/decks/build/playtest.tsx", 1, "✓"],
    ],
  );
});
