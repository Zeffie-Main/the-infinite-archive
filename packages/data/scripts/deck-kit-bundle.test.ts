import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import * as deckKitData from "../../deck-kit/lib/data.mjs";
import {
  bundledDeckKitFolder,
  bundledDeckKitFormat,
  bundledDeckKitManifestFile,
  bundledDeckKitManifestSchema,
  packBundledDeckKit,
  placeBundledDeckKitData,
  readBundledDeckKit,
  unpackBundledDeckKit,
  validateBundledDeckKitContent,
} from "./deck-kit-bundle.js";

const CARD_SCHEMA_VERSION = (deckKitData as typeof deckKitData & { CARD_SCHEMA_VERSION: number }).CARD_SCHEMA_VERSION;
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "mtg-deck-kit-bundle-"));
  roots.push(root);
  return root;
}

const authoredMeta = () => ({
  schemaVersion: CARD_SCHEMA_VERSION,
  fields: ["oracle_id", "name"],
  source: "https://data.scryfall.io/oracle-cards/fixture.json",
  updated_at: "2026-12-28T00:00:00.000Z",
  fetched_at: "2026-12-28T00:00:01.000Z",
  count: 1,
  printings: null,
  oracle_tags: null,
  refs: {
    fetched_at: "2026-12-28T00:00:01.000Z",
    sources: {
      pfirpfel: { url: "https://example.test/commander-decks.tar.gz", licence: "CC BY 4.0", credit: "Michael Kuenzli", count: 1 },
      cedh_ddb: { url: "https://example.test/database.json", licence: "MIT", credit: "© 2020 AverageDragon", count: 0 },
      precons: { source: "MTGJSON", count: 1 },
      forge_precons: { licence: "GPL-3.0", count: 0, skipped_duplicates: 0 },
    },
    decks: 2,
    cedh: 0,
    bytes: 1,
  },
  forge_lists: null,
  forge_refs: null,
});
const authoredRefs = () => ({
  fetched_at: "2026-12-28T00:00:01.000Z",
  sources: {
    pfirpfel: { url: "https://example.test/commander-decks.tar.gz", licence: "CC BY 4.0", credit: "Michael Kuenzli", count: 1 },
    cedh_ddb: { url: "https://example.test/database.json", licence: "MIT", credit: "© 2020 AverageDragon", count: 0 },
    precons: { source: "MTGJSON", count: 1 },
    forge_precons: { licence: "GPL-3.0", count: 0, skipped_duplicates: 0 },
  },
  decks: [
    {
      source: "pfirpfel",
      name: "Fixture Captain",
      file: "paper/Fixture Captain.txt",
      commanders: ["Fixture Captain"],
      cards: [{ name: "Sol Ring", quantity: 1 }],
    },
    {
      source: "precons",
      name: "Fixture Precon",
      file: "fixture-precon.json",
      commanders: ["Fixture Captain"],
      cards: [{ name: "Sol Ring", quantity: 1 }],
    },
  ],
  cedh: [],
});

async function authoredSource(root: string) {
  const source = join(root, "fetched");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "cards.json"), `${JSON.stringify([{ oracle_id: "fixture-1", name: "Fixture Captain" }])}\n`);
  await writeFile(join(source, "refs.json"), `${JSON.stringify(authoredRefs())}\n`);
  await writeFile(join(source, "meta.json"), `${JSON.stringify(authoredMeta(), null, 2)}\n`);
  return source;
}

async function packAuthored(root: string) {
  const source = await authoredSource(root);
  const output = join(root, "bundle");
  const manifest = await packBundledDeckKit({
    sourceDirectory: source,
    output,
    now: new Date("2026-12-29T00:00:00.000Z"),
  });
  return { source, output, manifest };
}

async function rewriteComponent(
  bundle: string,
  component: "cards" | "refs" | "meta",
  transform: (data: unknown) => unknown,
) {
  const manifestPath = join(bundle, bundledDeckKitManifestFile);
  const manifest = bundledDeckKitManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
  const name = component === "cards" ? "cards.json" : component === "refs" ? "refs.json" : "meta.json";
  const stored = join(bundle, component === "meta" ? name : `${name}.gz`);
  const bytes = await readFile(stored);
  const text = component === "meta" ? bytes.toString("utf8") : gunzipSync(bytes).toString("utf8");
  const next = Buffer.from(`${JSON.stringify(transform(JSON.parse(text)))}\n`, "utf8");
  await writeFile(stored, component === "meta" ? next : gzipSync(next));
  const storedBytes = await readFile(stored);
  const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
  manifest.files[component] = {
    sha256: sha(next),
    size: next.length,
    compressedSha256: sha(storedBytes),
    compressedSize: storedBytes.length,
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function expectEmptyDirectory(directory: string) {
  expect(await readdir(directory)).toEqual([]);
}

describe("bundled deck-kit pack and unpack", () => {
  it("packs and unpacks authored data with the manifest hashes and sizes", async () => {
    const root = await temporaryRoot();
    const { source, output, manifest } = await packAuthored(root);
    expect(manifest.format).toBe(bundledDeckKitFormat);
    expect(manifest.cardSchemaVersion).toBe(CARD_SCHEMA_VERSION);
    expect(manifest.builtAt).toBe("2026-12-29T00:00:00.000Z");
    expect(await readdir(output).then((names) => names.sort())).toEqual([
      "cards.json.gz",
      "manifest.json",
      "meta.json",
      "refs.json.gz",
    ]);
    for (const component of ["cards", "refs", "meta"] as const) {
      const file = manifest.files[component];
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(file.compressedSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(file.size).toBeGreaterThan(0);
      expect(file.compressedSize).toBeGreaterThan(0);
    }
    expect(await readBundledDeckKit(output)).toEqual(manifest);
    const unpacked = join(root, "unpacked");
    await unpackBundledDeckKit(output, unpacked);
    expect(await readdir(unpacked).then((names) => names.sort())).toEqual(["cards.json", "meta.json", "refs.json"]);
    for (const name of ["cards.json", "refs.json", "meta.json"]) {
      expect(await readFile(join(unpacked, name))).toEqual(await readFile(join(source, name)));
    }
  });

  it("refuses a damaged compressed file", async () => {
    const root = await temporaryRoot();
    const { output } = await packAuthored(root);
    const path = join(output, "cards.json.gz");
    const bytes = await readFile(path);
    bytes[bytes.length >> 1] = bytes[bytes.length >> 1]! ^ 0xff;
    await writeFile(path, bytes);
    await expect(unpackBundledDeckKit(output, join(root, "unpacked"))).rejects.toThrow(
      /hash check|unpacked|different bytes|incorrect header|incorrect data check/u,
    );
    await expect(lstat(join(root, "unpacked"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a file with the wrong size", async () => {
    const root = await temporaryRoot();
    const { output } = await packAuthored(root);
    const path = join(output, "refs.json.gz");
    await writeFile(path, (await readFile(path)).subarray(0, 5));
    await expect(readBundledDeckKit(output)).rejects.toThrow(/wrong size/u);
  });

  it("refuses another card schema version", async () => {
    const root = await temporaryRoot();
    const { output } = await packAuthored(root);
    const manifestPath = join(output, bundledDeckKitManifestFile);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { cardSchemaVersion: number };
    manifest.cardSchemaVersion += 1;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(readBundledDeckKit(output)).rejects.toThrow(/different card schema/u);
  });

  it("refuses Tagger role tags, Forge precons and local paths while packing", async () => {
    for (const damage of [
      async (source: string) => writeFile(join(source, "oracle-tags.json"), "{}\n"),
      async (source: string) => {
        const meta = authoredMeta();
        meta.oracle_tags = { source: "tagger" } as never;
        await writeFile(join(source, "meta.json"), JSON.stringify(meta));
      },
      async (source: string) => {
        const refs = authoredRefs();
        refs.decks.push({ source: "forge-precons", name: "Forge", file: "f.dck", commanders: [], cards: [] });
        await writeFile(join(source, "refs.json"), JSON.stringify(refs));
      },
      async (source: string) => {
        const meta = authoredMeta() as Record<string, unknown> & { refs: Record<string, unknown> };
        meta.refs.file = "C:\\Users\\fixture\\meta.json";
        await writeFile(join(source, "meta.json"), JSON.stringify(meta));
      },
      async (source: string) => {
        const refs = authoredRefs();
        (refs.sources.forge_precons as Record<string, unknown>).path = "C:\\Users\\fixture\\Forge";
        await writeFile(join(source, "refs.json"), JSON.stringify(refs));
      },
    ]) {
      const root = await temporaryRoot();
      const source = await authoredSource(root);
      await damage(source);
      await expect(packBundledDeckKit({ sourceDirectory: source, output: join(root, "bundle") })).rejects.toThrow();
      await expect(lstat(join(root, "bundle"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("refuses tags, Forge precons or a local path hidden inside a hashed bundle", async () => {
    const cases = [
      ["meta", (data: unknown) => ({ ...(data as object), oracle_tags: { source: "tagger" } })],
      ["meta", (data: unknown) => ({ ...(data as object), refs: { ...(data as { refs: object }).refs, file: "/tmp/refs.json" } })],
      ["meta", (data: unknown) => ({ ...(data as object), note: "C:\\Users\\fixture\\local.json" })],
      ["refs", (data: unknown) => ({ ...(data as object), note: "/home/fixture/refs.json" })],
      [
        "refs",
        (data: unknown) => ({
          ...(data as object),
          decks: [{ source: "forge-precons", name: "Forge", file: "f.dck", commanders: [], cards: [] }],
        }),
      ],
      [
        "refs",
        (data: unknown) => ({
          ...(data as object),
          sources: {
            ...(data as { sources: object }).sources,
            forge_precons: { path: "C:\\Users\\fixture\\Forge", count: 0 },
          },
        }),
      ],
    ] as const;
    for (const [component, transform] of cases) {
      const root = await temporaryRoot();
      const { output } = await packAuthored(root);
      await rewriteComponent(output, component, transform);
      await expect(unpackBundledDeckKit(output, join(root, "unpacked"))).rejects.toThrow();
    }
  });

  it("validates the kit's own card JSON parser", () => {
    expect(() =>
      validateBundledDeckKitContent({
        cardsText: "{}",
        refsText: JSON.stringify(authoredRefs()),
        metaText: JSON.stringify(authoredMeta()),
      }),
    ).toThrow(/not an array/u);
  });
});

describe("first-run deck-kit placement", () => {
  it("places all files with refs, meta and cards in that order", async () => {
    const root = await temporaryRoot();
    const { source, output } = await packAuthored(root);
    const bundleDirectory = join(root, "catalog-bundle");
    await mkdir(bundleDirectory);
    await rename(output, join(bundleDirectory, bundledDeckKitFolder));
    const dataDir = join(root, "data", "deck-kit");
    const result = await placeBundledDeckKitData({ bundleDirectory, dataDir });
    expect(result).toEqual({ state: "placed", files: ["refs", "meta", "cards"] });
    expect(await readdir(dataDir).then((names) => names.sort())).toEqual(["cards.json", "meta.json", "refs.json"]);
    for (const name of ["cards.json", "refs.json", "meta.json"]) {
      expect(await readFile(join(dataDir, name))).toEqual(await readFile(join(source, name)));
    }
  });

  it("never replaces an existing cards.json", async () => {
    const root = await temporaryRoot();
    const { output, source } = await packAuthored(root);
    const bundleDirectory = join(root, "catalog-bundle");
    await mkdir(bundleDirectory);
    await rename(output, join(bundleDirectory, bundledDeckKitFolder));
    const dataDir = join(root, "data", "deck-kit");
    await mkdir(dataDir, { recursive: true });
    const sentinel = Buffer.from("existing cards bytes\n");
    await writeFile(join(dataDir, "cards.json"), sentinel);
    const result = await placeBundledDeckKitData({ bundleDirectory, dataDir });
    expect(result).toEqual({ state: "present" });
    expect(await readFile(join(dataDir, "cards.json"))).toEqual(sentinel);
    expect(await readdir(dataDir)).toEqual(["cards.json"]);
    expect(await readFile(join(source, "cards.json"))).not.toEqual(sentinel);
  });

  it("never replaces an existing refs.json or meta.json when cards.json is absent", async () => {
    const root = await temporaryRoot();
    const { output } = await packAuthored(root);
    const bundleDirectory = join(root, "catalog-bundle");
    await mkdir(bundleDirectory);
    await rename(output, join(bundleDirectory, bundledDeckKitFolder));
    const dataDir = join(root, "data", "deck-kit");
    await mkdir(dataDir, { recursive: true });
    const refsSentinel = Buffer.from('{"existing":"refs"}\n');
    const metaSentinel = Buffer.from('{"existing":"meta"}\n');
    await writeFile(join(dataDir, "refs.json"), refsSentinel);
    await writeFile(join(dataDir, "meta.json"), metaSentinel);
    const result = await placeBundledDeckKitData({ bundleDirectory, dataDir });
    expect(result).toEqual({ state: "placed", files: ["cards"] });
    expect(await readFile(join(dataDir, "refs.json"))).toEqual(refsSentinel);
    expect(await readFile(join(dataDir, "meta.json"))).toEqual(metaSentinel);
    expect(await readdir(dataDir).then((names) => names.sort())).toEqual(["cards.json", "meta.json", "refs.json"]);
  });

  it("leaves nothing behind for a damaged bundle", async () => {
    const root = await temporaryRoot();
    const { output } = await packAuthored(root);
    const bundleDirectory = join(root, "catalog-bundle");
    await mkdir(bundleDirectory);
    await rename(output, join(bundleDirectory, bundledDeckKitFolder));
    const path = join(bundleDirectory, bundledDeckKitFolder, "cards.json.gz");
    const bytes = await readFile(path);
    bytes[bytes.length >> 1] = bytes[bytes.length >> 1]! ^ 0xff;
    await writeFile(path, bytes);
    const dataDir = join(root, "data", "deck-kit");
    await mkdir(dataDir, { recursive: true });
    await expect(placeBundledDeckKitData({ bundleDirectory, dataDir })).rejects.toThrow();
    await expectEmptyDirectory(dataDir);
  });

  it("is quiet when an older bundle has no deck-kit folder", async () => {
    const root = await temporaryRoot();
    const bundleDirectory = join(root, "catalog-bundle");
    await mkdir(bundleDirectory);
    const dataDir = join(root, "data", "deck-kit");
    await expect(placeBundledDeckKitData({ bundleDirectory, dataDir })).resolves.toEqual({ state: "absent" });
    await expect(lstat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps cards.json absent when placement stops after refs or meta", async () => {
    for (const point of ["after-refs", "after-meta"] as const) {
      const root = await temporaryRoot();
      const { output } = await packAuthored(root);
      const bundleDirectory = join(root, "catalog-bundle");
      await mkdir(bundleDirectory);
      await rename(output, join(bundleDirectory, bundledDeckKitFolder));
      const dataDir = join(root, "data", "deck-kit");
      await expect(
        placeBundledDeckKitData({
          bundleDirectory,
          dataDir,
          fault: (seen) => {
            if (seen === point) throw new Error(`crash ${seen}`);
          },
        }),
      ).rejects.toThrow(`crash ${point}`);
      await expectEmptyDirectory(dataDir);
    }
  });

  it("refuses invalid cards JSON even when its hash matches", async () => {
    const root = await temporaryRoot();
    const { output } = await packAuthored(root);
    const bundleDirectory = join(root, "catalog-bundle");
    await mkdir(bundleDirectory);
    await rename(output, join(bundleDirectory, bundledDeckKitFolder));
    await rewriteComponent(join(bundleDirectory, bundledDeckKitFolder), "cards", () => ({ not: "an array" }));
    const dataDir = join(root, "data", "deck-kit");
    await expect(placeBundledDeckKitData({ bundleDirectory, dataDir })).rejects.toThrow(/not an array/u);
    await expectEmptyDirectory(dataDir);
  });
});
