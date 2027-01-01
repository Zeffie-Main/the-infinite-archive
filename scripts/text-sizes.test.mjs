import { test } from "node:test";
import assert from "node:assert/strict";
import { findFixedFontSizes } from "./text-sizes.mjs";

test("fixed rem and px font sizes fail unless they are tokens", () => {
  const css = [
    ".token { --text-label: 0.8125rem; }",
    ".rem { font-size: 0.82rem; }",
    ".px { font-size: 12px; }",
    ".clamp { font-size: clamp(1rem, 2vw, 1.2rem); }",
    ".calc { font-size: calc(1rem + 2px); }",
    ".em { font-size: 0.8em; }",
    ".inherit { font-size: inherit; }",
    ".var { font-size: var(--text-body); }",
    ".shorthand { font: 600 15px / 1 system-ui, sans-serif; }",
    ".multiline { font:",
    '  400 1.25rem / 1.1 "Segoe UI", sans-serif; }',
    ".ignored-font { font: inherit; }",
    ".clamped-font { font: 500 clamp(1rem, 2vw, 1.2rem) / 1.2 system-ui, sans-serif; }",
  ].join("\n");
  const violations = findFixedFontSizes(css);
  assert.deepEqual(
    violations.map(({ line, literal, prop }) => [line, literal, prop]),
    [
      [2, "0.82rem", "font-size"],
      [3, "12px", "font-size"],
      [9, "15px", "font"],
      [11, "1.25rem", "font"],
    ],
  );
});
