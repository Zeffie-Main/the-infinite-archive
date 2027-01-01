// The installer's prebuilt deck-builder data (#2286): the kit's compact card file,
// licensed reference decks and the matching meta.json, packed as gzip files with a
// hash manifest. Only what may ship is allowed in: no Tagger tags, no Forge data
// (GPL) and no local paths. Another app schema refuses the bundle.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGunzip, createGzip } from "node:zlib";
import { z } from "zod";
import * as deckKitData from "../../deck-kit/lib/data.mjs";
import { transcode } from "./bundle-transcode.js";

const { parseCards } = deckKitData;
const CARD_SCHEMA_VERSION = (deckKitData as typeof deckKitData & { CARD_SCHEMA_VERSION: number }).CARD_SCHEMA_VERSION;

export const bundledDeckKitFormat = "mtg-tool-bundled-deck-kit-v1";
export const bundledDeckKitFolder = "deck-kit";
export const bundledDeckKitManifestFile = "manifest.json";
const components = { cards: "cards.json", refs: "refs.json", meta: "meta.json" } as const;
type Component = keyof typeof components;
const componentNames = Object.keys(components) as Component[];
const sha = z.string().regex(/^[0-9a-f]{64}$/u);
const size = z.number().int().positive().safe();
const componentFile = z.strictObject({ sha256: sha, size, compressedSha256: sha, compressedSize: size });
export const bundledDeckKitManifestSchema = z.strictObject({
  format: z.literal(bundledDeckKitFormat),
  cardSchemaVersion: z.number().int().positive(),
  builtAt: z.iso.datetime({ offset: true }),
  files: z.strictObject({ cards: componentFile, refs: componentFile, meta: componentFile }),
});
export type BundledDeckKitManifest = z.infer<typeof bundledDeckKitManifestSchema>;

const storedName = (component: Component) => (component === "meta" ? components.meta : `${components[component]}.gz`);
const absolutePath = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/u;

function assertNoLocalPath(value: unknown, field: string): void {
  if (typeof value === "string") {
    assert(!absolutePath.test(value), `Bundled deck-builder data has a local path in ${field}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoLocalPath(item, `${field}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) assertNoLocalPath(item, field ? `${field}.${key}` : key);
  }
}

/**
 * Validates the exact files that ship. Refuses Tagger role tags, Forge data and any
 * local path, and requires the kit's own card parser to accept cards.json.
 */
export function validateBundledDeckKitContent(input: {
  cardsText: string;
  refsText: string;
  metaText: string;
  cardSchemaVersion?: number;
}): { cards: ReturnType<typeof parseCards>; meta: Record<string, unknown>; refs: Record<string, unknown> } {
  const cards = parseCards(input.cardsText, components.cards);
  let meta: unknown;
  let refs: unknown;
  try {
    meta = JSON.parse(input.metaText);
  } catch {
    assert.fail("Bundled deck-builder meta.json is not valid JSON");
  }
  try {
    refs = JSON.parse(input.refsText);
  } catch {
    assert.fail("Bundled deck-builder refs.json is not valid JSON");
  }
  assert(meta && typeof meta === "object" && !Array.isArray(meta), "Bundled deck-builder meta.json is not an object");
  assert(refs && typeof refs === "object" && !Array.isArray(refs), "Bundled deck-builder refs.json is not an object");
  const metaRecord = meta as Record<string, unknown>;
  const refsRecord = refs as Record<string, unknown>;
  const schemaVersion = input.cardSchemaVersion ?? CARD_SCHEMA_VERSION;
  assert.equal(metaRecord.schemaVersion, schemaVersion, "Bundled deck-builder meta.json names another card schema");
  assert.equal(metaRecord.oracle_tags ?? null, null, "Bundled deck-builder data must not include Tagger role tags");
  assert.equal(metaRecord.forge_lists ?? null, null, "Bundled deck-builder data must not include Forge bracket lists");
  assert.equal(metaRecord.forge_refs ?? null, null, "Bundled deck-builder data must not include Forge references");
  const metaRefs = metaRecord.refs;
  if (metaRefs && typeof metaRefs === "object" && !Array.isArray(metaRefs)) {
    assert(!("file" in metaRefs), "Bundled deck-builder meta.json must not contain its local refs file path");
    const metaSources = (metaRefs as Record<string, unknown>).sources;
    if (metaSources && typeof metaSources === "object" && !Array.isArray(metaSources)) {
      const forge = (metaSources as Record<string, unknown>).forge_precons;
      if (forge && typeof forge === "object" && !Array.isArray(forge)) {
        assert(!("path" in forge), "Bundled deck-builder meta.json must not contain a Forge path");
      }
    }
  }
  const sources = refsRecord.sources;
  if (sources && typeof sources === "object" && !Array.isArray(sources)) {
    const forge = (sources as Record<string, unknown>).forge_precons;
    if (forge && typeof forge === "object" && !Array.isArray(forge)) {
      assert(!("path" in forge), "Bundled deck-builder refs.json must not contain a Forge path");
    }
  }
  const decks = refsRecord.decks;
  assert(Array.isArray(decks), "Bundled deck-builder refs.json has no decks array");
  assert(
    !decks.some(
      (deck) => deck && typeof deck === "object" && (deck as { source?: unknown }).source === "forge-precons",
    ),
    "Bundled deck-builder data must not include Forge precons",
  );
  assertNoLocalPath(meta, "meta.json");
  assertNoLocalPath(refs, "refs.json");
  return { cards, meta: metaRecord, refs: refsRecord };
}

/** Removes the absolute paths the kit's fetch records into meta.json and refs.json. */
export function stripDeckKitLocalPaths(meta: Record<string, unknown>, refs: Record<string, unknown>): void {
  const metaRefs = meta.refs;
  if (metaRefs && typeof metaRefs === "object" && !Array.isArray(metaRefs)) {
    delete (metaRefs as Record<string, unknown>).file;
    const metaSources = (metaRefs as Record<string, unknown>).sources;
    if (metaSources && typeof metaSources === "object" && !Array.isArray(metaSources)) {
      const forge = (metaSources as Record<string, unknown>).forge_precons;
      if (forge && typeof forge === "object" && !Array.isArray(forge)) delete (forge as Record<string, unknown>).path;
    }
  }
  const sources = refs.sources;
  if (sources && typeof sources === "object" && !Array.isArray(sources)) {
    const forge = (sources as Record<string, unknown>).forge_precons;
    if (forge && typeof forge === "object" && !Array.isArray(forge)) delete (forge as Record<string, unknown>).path;
  }
}

async function fileSize(path: string): Promise<number | undefined> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return info?.isFile() ? info.size : undefined;
}

/** Reads and cross-checks the manifest, schema version and stored file sizes. */
export async function readBundledDeckKit(directory: string): Promise<BundledDeckKitManifest> {
  let manifest: BundledDeckKitManifest;
  try {
    manifest = bundledDeckKitManifestSchema.parse(
      JSON.parse(await readFile(join(directory, bundledDeckKitManifestFile), "utf8")),
    );
  } catch (error) {
    assert.fail(
      `Bundled deck-builder manifest is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  assert.equal(
    manifest.cardSchemaVersion,
    CARD_SCHEMA_VERSION,
    "The bundled deck-builder data was built for a different card schema",
  );
  assert.equal(
    await fileSize(join(directory, "oracle-tags.json")),
    undefined,
    "A bundled deck-builder folder must not include Tagger role tags",
  );
  for (const component of componentNames) {
    const stored = storedName(component);
    const expected = manifest.files[component];
    const actual = await fileSize(join(directory, stored));
    assert.notEqual(actual, undefined, `Bundled deck-builder file ${stored} is missing`);
    assert.equal(actual, expected.compressedSize, `Bundled deck-builder file ${stored} has the wrong size`);
    if (component === "meta") {
      assert.equal(expected.sha256, expected.compressedSha256, "Bundled deck-builder meta hash is inconsistent");
      assert.equal(expected.size, expected.compressedSize, "Bundled deck-builder meta size is inconsistent");
    }
  }
  return manifest;
}

async function unpackComponent(
  directory: string,
  manifest: BundledDeckKitManifest,
  component: Component,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  const expected = manifest.files[component];
  if (component === "meta") {
    const bytes = await readFile(join(directory, storedName(component)), { signal });
    assert.equal(bytes.length, expected.size, "A bundled deck-builder file has the wrong size");
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      expected.sha256,
      "Bundled deck-builder meta failed its hash check",
    );
    await writeFile(destination, bytes, { flag: "wx" });
    return;
  }
  const result = await transcode(
    join(directory, storedName(component)),
    destination,
    createGunzip(),
    { inputLimit: expected.compressedSize, outputLimit: expected.size },
    signal,
  );
  assert.equal(result.inputSha256, expected.compressedSha256, "A bundled deck-builder file failed its hash check");
  assert.equal(result.outputSha256, expected.sha256, "A bundled deck-builder file unpacked to different bytes");
  assert.equal(result.outputSize, expected.size, "A bundled deck-builder file unpacked to the wrong size");
}

/**
 * Packs an already-fetched data folder (cards.json, refs.json, meta.json) into
 * `output`, which must not exist. Validation happens before anything is written.
 */
export async function packBundledDeckKit(options: {
  sourceDirectory: string;
  output: string;
  now?: Date;
}): Promise<BundledDeckKitManifest> {
  const { sourceDirectory, output } = options;
  assert.equal(
    await fileSize(join(sourceDirectory, "oracle-tags.json")),
    undefined,
    "Bundled deck-builder data must not include Tagger role tags",
  );
  const cardsText = await readFile(join(sourceDirectory, components.cards), "utf8");
  const refsText = await readFile(join(sourceDirectory, components.refs), "utf8");
  const metaText = await readFile(join(sourceDirectory, components.meta), "utf8");
  validateBundledDeckKitContent({ cardsText, refsText, metaText });
  await mkdir(output);
  try {
    const files = {} as BundledDeckKitManifest["files"];
    const unlimited = { inputLimit: Number.MAX_SAFE_INTEGER, outputLimit: Number.MAX_SAFE_INTEGER };
    for (const component of ["cards", "refs"] as const) {
      const result = await transcode(
        join(sourceDirectory, components[component]),
        join(output, storedName(component)),
        createGzip({ level: 9 }),
        unlimited,
      );
      files[component] = {
        sha256: result.inputSha256,
        size: result.inputSize,
        compressedSha256: result.outputSha256,
        compressedSize: result.outputSize,
      };
    }
    const metaBytes = Buffer.from(metaText, "utf8");
    const metaSha = createHash("sha256").update(metaBytes).digest("hex");
    await writeFile(join(output, components.meta), metaBytes, { flag: "wx" });
    files.meta = {
      sha256: metaSha,
      size: metaBytes.length,
      compressedSha256: metaSha,
      compressedSize: metaBytes.length,
    };
    const manifest = bundledDeckKitManifestSchema.parse({
      format: bundledDeckKitFormat,
      cardSchemaVersion: CARD_SCHEMA_VERSION,
      builtAt: (options.now ?? new Date()).toISOString(),
      files,
    });
    await writeFile(join(output, bundledDeckKitManifestFile), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    return manifest;
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

/** Verifies and decompresses a bundle into a new destination directory. */
export async function unpackBundledDeckKit(
  directory: string,
  destination: string,
  signal?: AbortSignal,
): Promise<BundledDeckKitManifest> {
  const manifest = await readBundledDeckKit(directory);
  await mkdir(destination);
  try {
    for (const component of componentNames) {
      await unpackComponent(directory, manifest, component, join(destination, components[component]), signal);
    }
    const cardsText = await readFile(join(destination, components.cards), "utf8");
    const refsText = await readFile(join(destination, components.refs), "utf8");
    const metaText = await readFile(join(destination, components.meta), "utf8");
    validateBundledDeckKitContent({ cardsText, refsText, metaText, cardSchemaVersion: manifest.cardSchemaVersion });
    return manifest;
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return info !== undefined;
}

export type PlaceBundledDeckKitResult = { state: "absent" | "present" } | { state: "placed"; files: Component[] };

/**
 * First-run placement (#2286): only when cards.json is absent, verify and unpack
 * into temporary names in the data folder, validate, then rename refs.json, meta.json
 * and cards.json last so a crash never leaves cards without its companions. Existing
 * files are never replaced. A bundle without deck-kit (an older installer) is quiet.
 */
export async function placeBundledDeckKitData(options: {
  bundleDirectory: string;
  dataDir: string;
  signal?: AbortSignal;
  /** Test seam: called after each rename, before the next file is placed. */
  fault?: (point: "after-refs" | "after-meta") => void;
}): Promise<PlaceBundledDeckKitResult> {
  const { bundleDirectory, dataDir, signal, fault } = options;
  const directory = join(bundleDirectory, bundledDeckKitFolder);
  const bundleInfo = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!bundleInfo || !bundleInfo.isDirectory()) return { state: "absent" };
  if (await exists(join(dataDir, components.cards))) return { state: "present" };
  const manifest = await readBundledDeckKit(directory);
  await mkdir(dataDir, { recursive: true });
  const temps = Object.fromEntries(
    componentNames.map((component) => [component, join(dataDir, `.${components[component]}.${randomUUID()}.tmp`)]),
  ) as Record<Component, string>;
  const created: string[] = [];
  try {
    for (const component of componentNames) {
      signal?.throwIfAborted();
      await unpackComponent(directory, manifest, component, temps[component], signal);
    }
    const cardsText = await readFile(temps.cards, "utf8");
    const refsText = await readFile(temps.refs, "utf8");
    const metaText = await readFile(temps.meta, "utf8");
    validateBundledDeckKitContent({ cardsText, refsText, metaText, cardSchemaVersion: manifest.cardSchemaVersion });
    signal?.throwIfAborted();
    const placed: Component[] = [];
    for (const component of ["refs", "meta", "cards"] as const) {
      const target = join(dataDir, components[component]);
      if (await exists(target)) {
        if (component === "cards") {
          // Another first run won while we unpacked; leave both copies untouched.
          await rm(temps[component], { force: true });
        }
        continue;
      }
      if (component === "cards") signal?.throwIfAborted();
      await rename(temps[component], target);
      created.push(target);
      placed.push(component);
      if (component === "refs" || component === "meta") fault?.(component === "refs" ? "after-refs" : "after-meta");
    }
    return { state: "placed", files: placed };
  } catch (error) {
    // Only remove files this call created, and only before cards.json exists.
    if (!(await exists(join(dataDir, components.cards)))) {
      for (const path of created.reverse()) await rm(path, { force: true });
    }
    throw error;
  } finally {
    for (const temp of Object.values(temps)) await rm(temp, { force: true });
  }
}
