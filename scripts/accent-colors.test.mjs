import { test } from "node:test";
import assert from "node:assert/strict";
import {
  colorCountExceedsLimit,
  findGoldLiterals,
  findGreyLiterals,
  findShadowBlackLiterals,
  findWarmAlphaLiterals,
  findWhiteAlphaLiterals,
  isGoldColor,
} from "./accent-colors.mjs";

test("gold literal detection ignores grey and allow-listed bracket colours", () => {
  assert.equal(isGoldColor("#d3a951"), true);
  assert.equal(isGoldColor("rgba(211, 169, 81, 0.5)"), true);
  assert.equal(isGoldColor("#808080"), false);
  const css = [
    ".gold { color: #d3a951; }",
    ".gold-alpha { background: rgba(211, 169, 81, 0.5); }",
    ".grey { color: #808080; }",
    ".bracket { color: #edb984; }",
  ].join("\n");
  assert.deepEqual(
    findGoldLiterals(css, "tokens.css", ["tokens.css:#edb984"]).map(({ line, literal }) => [line, literal]),
    [
      [1, "#d3a951"],
      [2, "rgba(211, 169, 81, 0.5)"],
    ],
  );
  assert.deepEqual(findGoldLiterals(".gold { color: #d3a951; }", "tokens.css", ["tokens.css:#d3a951"]), []);
});

test("grey literal detection finds fixed greys, names nearest token and accepts excluded colours", () => {
  const css = [
    ".dark { color: #202020; }",
    ".warm { color: #efece4; }",
    ".translucent { background: rgb(32 32 32 / 50%); }",
    ".white { color: #fff; }",
    ".black { color: #000; }",
    ":root { --grey-20: #202020; }",
    ".allowed { color: #808080; }",
    ".burgundy { color: #7a2020; }",
  ].join("\n");
  const violations = findGreyLiterals(css, "tokens.css", ["tokens.css:#808080"]);
  assert.deepEqual(
    violations.map(({ file, line, literal, token }) => [file, line, literal, token]),
    [
      ["tokens.css", 1, "#202020", "--grey-20"],
      ["tokens.css", 2, "#efece4", "--warm-ef"],
      ["tokens.css", 3, "rgb(32 32 32 / 50%)", "--grey-20"],
    ],
  );
  assert.deepEqual(findGreyLiterals(".dark { color: #202020; }", "tokens.css", ["tokens.css:#202020"]), []);
});

test("warm alpha checks find fixed literals and accept the warm token form", () => {
  const css = [
    ".border { border: 1px solid rgba(239, 236, 228, 0.2); }",
    ".line { border-top: 1px solid rgb(239 236 228 / 12%); }",
    ".token { border: 1px solid rgb(from var(--warm-ef) r g b / 0.2); }",
  ].join("\n");
  assert.deepEqual(
    findWarmAlphaLiterals(css).map(({ line, literal }) => [line, literal]),
    [
      [1, "rgba(239, 236, 228, 0.2)"],
      [2, "rgb(239 236 228 / 12%)"],
    ],
  );
});

test("white alpha checks find fixed literals and accept the lift token form", () => {
  const css = [
    ".hover { background: rgba(255, 255, 255, 0.08); }",
    ".track { stroke: rgb(255 255 255 / 10%); }",
    ".token { background: rgb(from var(--lift) r g b / 0.08); }",
  ].join("\n");
  assert.deepEqual(
    findWhiteAlphaLiterals(css).map(({ line, literal }) => [line, literal]),
    [
      [1, "rgba(255, 255, 255, 0.08)"],
      [2, "rgb(255 255 255 / 10%)"],
    ],
  );
});

test("shadow black checks find box-shadow and drop-shadow black and accept the shade token", () => {
  const css = [
    ".panel { box-shadow: 0 8px 24px #0008; }",
    ".dialog {",
    "  box-shadow: 0 16px 40px rgb(0 0 0 / 55%);",
    "}",
    ".icon { filter: drop-shadow(0 1px 3px #000); }",
    ".label { text-shadow: 0 2px 10px #000; }",
    ".token { box-shadow: 0 8px 24px rgb(from var(--shade) r g b / 0.533); }",
  ].join("\n");
  assert.deepEqual(
    findShadowBlackLiterals(css).map(({ line, literal }) => [line, literal]),
    [
      [1, "#0008"],
      [3, "rgb(0 0 0 / 55%)"],
      [5, "#000"],
    ],
  );
});

test("colour exception counts allow a listed file at its limit and fail when the count rises", () => {
  const limits = { "listed.css": 1 };
  const one = [".a { background: rgba(255, 255, 255, 0.08); }"];
  const two = [...one, ".b { background: rgb(255 255 255 / 8%); }"];
  assert.equal(colorCountExceedsLimit(findWhiteAlphaLiterals(one.join("\n")), "listed.css", limits), false);
  assert.equal(colorCountExceedsLimit(findWhiteAlphaLiterals(two.join("\n")), "listed.css", limits), true);
  assert.equal(colorCountExceedsLimit(findWhiteAlphaLiterals(one.join("\n")), "unlisted.css", limits), true);
});
