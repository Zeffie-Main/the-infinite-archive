import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCatalogReaderOwnerManifest } from "./catalog-reader-owners.mjs";
import {
  accentLiteralAllowList,
  colorCountExceedsLimit,
  findGoldLiterals,
  findGreyLiterals,
  findShadowBlackLiterals,
  findWarmAlphaLiterals,
  findWhiteAlphaLiterals,
  shadowBlackLimits,
  whiteAlphaLimits,
} from "./accent-colors.mjs";
import { findFixedFontSizes, fixedTextSizeLimits } from "./text-sizes.mjs";
import { findIconGlyphs } from "./ui-icons.mjs";
import { checkDocumentation } from "./documentation-check.mjs";
import { checkDocFootprint } from "./doc-footprint-check.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await assertCatalogReaderOwnerManifest();
// A literal NUL makes git treat a source file as binary and hides its diffs from review; write the escape instead.
for (const file of execFileSync("git", ["ls-files", "-z", "--", "*.ts", "*.tsx", "*.mjs", "*.css"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\u0000")
  .filter(Boolean))
  assert.ok(!(await readFile(join(root, file))).includes(0), file + ": contains a literal NUL byte");
// Interface icons are drawn by apps/web/src/shared/icons.tsx (#2259): no typed icon glyphs in web source.
for (const file of execFileSync("git", ["ls-files", "-z", "--", "apps/web/src"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\u0000")
  .filter((file) => /\.(tsx?|css)$/.test(file))) {
  const source = await readFile(join(root, file), "utf8");
  const violations = findIconGlyphs(source, file);
  assert.ok(
    violations.length === 0,
    file +
      ": typed character used as an icon at " +
      violations.map((v) => `line ${v.line} ${v.char}`).join(", ") +
      "; use Icon from apps/web/src/shared/icons.tsx",
  );
}
// Gold is an accent colour token (#1348): raw gold literals belong only in the --accent* definitions or the allow-list.
for (const file of execFileSync("git", ["ls-files", "-z", "--", "apps/web/src"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\u0000")
  .filter((file) => file.endsWith(".css"))) {
  const css = await readFile(join(root, file), "utf8");
  const violations = findGoldLiterals(css, file, accentLiteralAllowList);
  assert.ok(
    violations.length === 0,
    file +
      ": raw gold colour literal at " +
      violations.map((v) => `line ${v.line} ${v.literal}`).join(", ") +
      "; use an accent token",
  );
  const sizeViolations = findFixedFontSizes(css);
  const sizeLimit = fixedTextSizeLimits[file] ?? 0;
  assert.ok(
    sizeViolations.length <= sizeLimit,
    file +
      `: ${sizeViolations.length} fixed font sizes, at most ${sizeLimit} allowed, at ` +
      sizeViolations.map((v) => `line ${v.line} ${v.literal}`).join(", ") +
      "; use a --text-* token",
  );
  const greyViolations = findGreyLiterals(css, file, accentLiteralAllowList);
  assert.ok(
    greyViolations.length === 0,
    file +
      ": fixed grey colour literal at " +
      greyViolations.map((v) => `line ${v.line} ${v.literal} (nearest token ${v.token})`).join(", ") +
      "; use a grey or warm token",
  );
  const warmViolations = findWarmAlphaLiterals(css);
  assert.ok(
    warmViolations.length === 0,
    file +
      ": fixed warm alpha colour at " +
      warmViolations.map((v) => `line ${v.line} ${v.literal}`).join(", ") +
      "; use rgb(from var(--warm-ef) r g b / A)",
  );
  const whiteViolations = findWhiteAlphaLiterals(css);
  assert.ok(
    !colorCountExceedsLimit(whiteViolations, file, whiteAlphaLimits),
    file +
      `: ${whiteViolations.length} white alpha colours, at most ${whiteAlphaLimits[file] ?? 0} allowed, at ` +
      whiteViolations.map((v) => `line ${v.line} ${v.literal}`).join(", ") +
      "; use rgb(from var(--lift) r g b / A)",
  );
  const shadowViolations = findShadowBlackLiterals(css);
  assert.ok(
    !colorCountExceedsLimit(shadowViolations, file, shadowBlackLimits),
    file +
      `: ${shadowViolations.length} black shadows, at most ${shadowBlackLimits[file] ?? 0} allowed, at ` +
      shadowViolations.map((v) => `line ${v.line} ${v.literal}`).join(", ") +
      "; use rgb(from var(--shade) r g b / A)",
  );
}
const read = (path) => readFile(join(root, path), "utf8");
const json = async (path) => JSON.parse(await read(path));
const index = await json("data/evaluation-decks/index.json");
assert.equal(index.schemaVersion, 1);
assert.ok(index.decks.length >= 3, "Need at least three archetypes");
const ids = new Set();
const archetypes = new Set();
const basics = new Set(["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"]);
let scenarios = 0;
const total = (entries) => entries.reduce((sum, entry) => sum + entry.quantity, 0);
function checkEntries(entries, context) {
  const names = new Set();
  for (const entry of entries) {
    assert.ok(typeof entry.name === "string" && entry.name.trim(), context + ": name");
    assert.ok(Number.isSafeInteger(entry.quantity) && entry.quantity > 0, context + ": quantity");
    assert.ok(!names.has(entry.name), context + ": repeated row " + entry.name);
    names.add(entry.name);
    assert.ok(basics.has(entry.name) || entry.quantity === 1, context + ": nonbasic duplicate");
  }
}
for (const item of index.decks) {
  assert.ok(!ids.has(item.id), "Duplicate deck id");
  ids.add(item.id);
  archetypes.add(item.archetype);
  assert.match(item.file, /^[a-z0-9-]+\.json$/);
  const deck = await json("data/evaluation-decks/" + item.file);
  assert.equal(deck.schemaVersion, 1);
  assert.equal(deck.id, item.id);
  assert.equal(deck.archetype, item.archetype);
  assert.equal(item.expectedCards, 100);
  const all = [...deck.commanders, ...deck.mainboard];
  checkEntries(all, deck.id);
  assert.equal(total(deck.commanders), 1, deck.id + ": these seed decks use one commander");
  assert.equal(total(all), item.expectedCards, deck.id + ": size");
  assert.equal(deck.verification.oracleResolution, "pending-phase-1");
  assert.equal(deck.verification.rulesLegality, "pending-phase-2");
  assert.equal(deck.verification.quality, "unrated-evaluation-input");
  assert.ok(deck.provenance && deck.focus.length > 0);
  const scenarioIds = new Set();
  for (const scenario of deck.scenarios) {
    assert.ok(!scenarioIds.has(scenario.id), deck.id + ": duplicate scenario");
    scenarioIds.add(scenario.id);
    assert.equal(new Set(scenario.remove).size, scenario.remove.length);
    assert.ok(scenario.expected);
    const quantities = new Map(deck.mainboard.map((e) => [e.name, e.quantity]));
    for (const name of scenario.remove) {
      assert.ok(quantities.has(name), deck.id + ": missing removal " + name);
      quantities.set(name, quantities.get(name) - 1);
    }
    for (const entry of scenario.add) {
      assert.ok(Number.isSafeInteger(entry.quantity) && entry.quantity > 0);
      quantities.set(entry.name, (quantities.get(entry.name) ?? 0) + entry.quantity);
    }
    const changed = [...quantities]
      .filter(([, quantity]) => quantity > 0)
      .map(([name, quantity]) => ({ name, quantity }));
    checkEntries([...deck.commanders, ...changed], deck.id + "/" + scenario.id);
    assert.equal(total(changed) + total(deck.commanders), 100, scenario.id + ": size changed");
    scenarios++;
  }
}
assert.equal(archetypes.size, index.decks.length, "Archetypes should be distinct");
const preferences = await json("config/default-preferences.json");
assert.equal(preferences.schemaVersion, 1);
assert.equal(preferences.deployment, "local-private");
assert.equal(preferences.budget.amount, null, "Personal budget must stay unset");
assert.equal(preferences.targetBracket, null);
assert.equal(preferences.cloudAi, false);
assert.equal(preferences.telemetry, false);
const acceptance = await json("data/fixtures/acceptance-cases.json");
assert.equal(acceptance.schemaVersion, 1);
assert.equal(new Set(acceptance.cases.map((c) => c.id)).size, acceptance.cases.length);
for (const c of acceptance.cases) {
  assert.ok(Number.isInteger(c.phase) && c.phase >= 1 && c.phase <= 12);
  assert.ok(c.input && typeof c.expected === "string" && c.expected.trim());
  if (typeof c.input.rawCsv === "string") {
    assert.ok(c.input.rawCsv.includes("\r\n"), c.id + ": expected actual CSV line endings");
    assert.ok(!c.input.rawCsv.includes("\\r\\n"), c.id + ": literal escape sequences are not CSV lines");
  }
}
// The public copy (#1616) has no docs/ folder, so it has no footprint to check.
if (existsSync(join(root, "docs"))) {
  const footprint = await checkDocFootprint(root);
  for (const note of footprint.notes) console.log(note);
  assert.equal(footprint.errors.length, 0, footprint.errors.join("\n"));
}
const documentation = await checkDocumentation(root);
assert.equal(documentation.errors.length, 0, documentation.errors.join("\n"));
console.log(
  "PASS: " +
    index.decks.length +
    " 100-card decks, " +
    scenarios +
    " count-preserving scenarios, " +
    acceptance.cases.length +
    " acceptance specifications, preference defaults, and " +
    documentation.documents +
    " documents.",
);
console.log(
  "Scope: fixture structure, documentation targets/anchors and declared commands. Product behavior and Commander legality are not tested.",
);
