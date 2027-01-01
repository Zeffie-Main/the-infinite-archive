import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkCatalogBundle, checkDeckKitBundle } from "../apps/desktop/scripts/build-installer.mjs";

async function bundleWith(t, catalogSchemaVersion = 26) {
  const directory = await mkdtemp(join(tmpdir(), "archive-catalog-bundle-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const catalog = Buffer.from("catalog");
  const user = Buffer.from("user");
  await writeFile(join(directory, "legacy-catalog.sqlite.gz"), catalog);
  await writeFile(join(directory, "user.sqlite.gz"), user);
  const manifest = {
    format: "mtg-tool-bundled-catalog-v1",
    files: {
      catalog: { compressedSize: catalog.length },
      user: { compressedSize: user.length },
    },
  };
  if (catalogSchemaVersion !== null) manifest.catalogSchemaVersion = catalogSchemaVersion;
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
  return { directory, bytes: catalog.length + user.length };
}

test("checkCatalogBundle accepts a bundle at the current schema version", async (t) => {
  const { directory, bytes } = await bundleWith(t);
  assert.equal(await checkCatalogBundle(directory, 26), bytes);
});

for (const [label, version] of [
  ["lower", 25],
  ["higher", 27],
]) {
  test(`checkCatalogBundle refuses a ${label} schema version`, async (t) => {
    const { directory } = await bundleWith(t, version);
    await assert.rejects(checkCatalogBundle(directory, 26), (error) => {
      assert.match(error.message, new RegExp(`schema ${version}`, "u"));
      assert.match(error.message, /needs 26\./u);
      assert.match(error.message, /pnpm bundled-catalog:build/u);
      return true;
    });
  });
}

test("checkCatalogBundle refuses a missing schema version", async (t) => {
  const { directory } = await bundleWith(t, null);
  await assert.rejects(checkCatalogBundle(directory, 26), (error) => {
    assert.match(error.message, /schema missing/u);
    assert.match(error.message, /needs 26\./u);
    assert.match(error.message, /pnpm bundled-catalog:build/u);
    return true;
  });
});

test("checkCatalogBundle refuses a cut-off catalog file", async (t) => {
  const { directory } = await bundleWith(t, 26);
  await writeFile(join(directory, "legacy-catalog.sqlite.gz"), Buffer.from("cata"));
  await assert.rejects(checkCatalogBundle(directory, 26), /missing or cut off/u);
});

async function withDeckKit(t, options = {}) {
  const { directory } = await bundleWith(t);
  const { cardSchemaVersion = 4, format = "mtg-tool-bundled-deck-kit-v1", omit = null } = options;
  const kit = join(directory, "deck-kit");
  await mkdir(kit);
  const files = {
    cards: Buffer.from("cards-compressed"),
    refs: Buffer.from("refs-compressed"),
    meta: Buffer.from("{}"),
  };
  for (const [key, name] of [
    ["cards", "cards.json.gz"],
    ["refs", "refs.json.gz"],
    ["meta", "meta.json"],
  ]) {
    await writeFile(join(kit, name), files[key]);
  }
  if (omit) await rm(join(kit, omit));
  const manifest = {
    format,
    cardSchemaVersion,
    files: Object.fromEntries(Object.entries(files).map(([key, bytes]) => [key, { compressedSize: bytes.length }])),
  };
  await writeFile(join(kit, "manifest.json"), JSON.stringify(manifest));
  return { directory, kit };
}

test("checkDeckKitBundle accepts deck-builder data at the current card schema", async (t) => {
  const { directory } = await withDeckKit(t);
  const bytes = Buffer.byteLength("cards-compressed") + Buffer.byteLength("refs-compressed") + 2;
  assert.equal(await checkDeckKitBundle(directory, 4), bytes);
});

test("checkDeckKitBundle refuses missing data, wrong schema and a cut-off file with a build hint", async (t) => {
  const missing = await bundleWith(t);
  await assert.rejects(checkDeckKitBundle(missing.directory, 4), (error) => {
    assert.match(error.message, /pnpm bundled-deck-kit:build/u);
    return true;
  });
  const stale = await withDeckKit(t, { cardSchemaVersion: 3 });
  await assert.rejects(checkDeckKitBundle(stale.directory, 4), (error) => {
    assert.match(error.message, /card schema 3/u);
    assert.match(error.message, /needs 4/u);
    assert.match(error.message, /pnpm bundled-deck-kit:build/u);
    return true;
  });
  const cut = await withDeckKit(t, { omit: "refs.json.gz" });
  await assert.rejects(checkDeckKitBundle(cut.directory, 4), /missing or cut off/u);
});
