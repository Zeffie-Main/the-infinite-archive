import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ASSET_DIRECTORY,
  checkBundle,
  MANIFEST_FILE,
  projectRoot,
  SYMBOLOGY_URL,
  selectSymbols,
  validateSvg,
} from "./fetch-mana-symbols.mjs";

test("the committed mana-symbol bundle matches its provenance manifest", async () => {
  const result = await checkBundle(projectRoot);
  assert.equal(result.symbolCount, 84);
  assert.ok(result.totalBytes > 0 && result.totalBytes <= 512 * 1024);
  const manifest = JSON.parse(await readFile(join(projectRoot, ASSET_DIRECTORY, MANIFEST_FILE), "utf8"));
  assert.equal(manifest.source, SYMBOLOGY_URL);
  assert.equal(manifest.fetchedAt, result.fetchedAt);
  assert.equal(manifest.symbolCount, result.symbolCount);
  for (const symbol of [
    "{W}",
    "{U}",
    "{B}",
    "{R}",
    "{G}",
    "{C}",
    "{2}",
    "{W/U}",
    "{2/W}",
    "{W/P}",
    "{T}",
    "{Q}",
    "{E}",
    "{TK}",
    "{P}",
    "{CHAOS}",
    "{PW}",
    "{A}",
    "{D}",
  ]) {
    assert.ok(manifest.symbols[symbol], `${symbol} must be bundled`);
  }
});

test("symbol selection rejects a non-Scryfall asset URI", () => {
  const payload = {
    data: Array.from({ length: 60 }, (_, index) => ({
      symbol: `{${index}}`,
      english: `${index} generic mana`,
      svg_uri: `https://svgs.scryfall.io/card-symbols/${index}.svg`,
      represents_mana: true,
    })),
  };
  assert.equal(selectSymbols(payload).length, 60);
  payload.data[0].svg_uri = "https://example.com/0.svg";
  assert.throws(() => selectSymbols(payload), /approved svgs\.scryfall\.io host/);
});

test("symbol selection adds rules-text symbols but no other non-mana symbol", () => {
  const symbol = (name, represents_mana) => ({
    symbol: `{${name}}`,
    english: name,
    svg_uri: `https://svgs.scryfall.io/card-symbols/${name}.svg`,
    represents_mana,
  });
  const mana = Array.from({ length: 60 }, (_, index) => symbol(String(index), true));
  const selected = selectSymbols({
    data: [
      ...mana,
      symbol("T", false),
      symbol("Q", false),
      symbol("E", false),
      symbol("TK", false),
      symbol("P", false),
      symbol("CHAOS", false),
      symbol("PW", false),
      symbol("A", false),
      symbol("D", false),
      symbol("X", false),
    ],
  });
  assert.deepEqual(
    selected.map((item) => item.symbol).filter((name) => /[A-Z]/.test(name)),
    ["{A}", "{CHAOS}", "{D}", "{E}", "{PW}", "{P}", "{Q}", "{TK}", "{T}"],
  );
});

test("SVG validation accepts the bundled shape and rejects active or external content", () => {
  const encode = (value) => new TextEncoder().encode(value);
  assert.doesNotThrow(() =>
    validateSvg(encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0"/></svg>')),
  );
  assert.doesNotThrow(() =>
    validateSvg(
      encode(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><g stroke="#fff" fill="none"><path d="M0 0" fill="#000"/></g></svg>',
      ),
    ),
  );
  for (const bad of [
    "<svg><script>alert(1)</script></svg>",
    "<svg><foreignObject></foreignObject></svg>",
    '<svg onload="alert(1)"></svg>',
    "<svg><style>@import url(https://evil);</style></svg>",
    '<svg><path fill="url(https://evil)"/></svg>',
    '<svg><use href="https://evil/x.svg"/></svg>',
    '<svg><path xlink:href="https://evil/x.svg"/></svg>',
    '<svg><path d="javascript:alert(1)"/></svg>',
    '<svg><path d="M0 0" data-x="1"/></svg>',
    '<svg><path d="M0 0" style="fill:red"/></svg>',
    '<!DOCTYPE svg [<!ENTITY x SYSTEM "x">]><svg/>',
  ]) {
    assert.throws(() => validateSvg(encode(bad)), /Mana symbol/, bad);
  }
});

test("--check rejects a tampered bundle copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "mana-symbols-tamper-"));
  try {
    await cp(join(projectRoot, ASSET_DIRECTORY), join(root, ASSET_DIRECTORY), { recursive: true });
    await mkdir(join(root, "apps/web/src"), { recursive: true });
    await cp(join(projectRoot, "apps/web/src/mana-symbol-bundle.ts"), join(root, "apps/web/src/mana-symbol-bundle.ts"));
    const target = join(root, ASSET_DIRECTORY, "W.svg");
    const bytes = await readFile(target);
    const colorStart = bytes.indexOf(0x23);
    assert.ok(colorStart >= 0 && colorStart + 1 < bytes.length);
    bytes[colorStart + 1] ^= 0x01;
    await writeFile(target, bytes);
    await assert.rejects(checkBundle(root), /Manifest hash or byte length/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
