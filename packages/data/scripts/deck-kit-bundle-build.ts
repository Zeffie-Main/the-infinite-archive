// Builds the installer's deck-builder data (#2286): the kit's compact card file,
// licensed reference decks and meta.json, fetched through the kit's own client with
// FORGE_HOME pointing at a folder that does not exist so Forge's GPL lists and
// precons can never enter the bundle. The temp root lives under .local and is removed.
// Usage: tsx deck-kit-bundle-build.ts [bundled-catalog-folder]   (default .local/bundled-catalog)
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SCRYFALL_USER_AGENT } from "../src/scryfall-client.js";
import {
  bundledDeckKitFolder,
  packBundledDeckKit,
  stripDeckKitLocalPaths,
  type BundledDeckKitManifest,
} from "./deck-kit-bundle.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

// Forge's bracket lists and precons are GPL and must not ship. This is set before
// the kit's fetch module loads, so it never falls back to a real Forge folder.
process.env.FORGE_HOME = join(repoRoot, ".local", `deck-kit-forge-absent-${randomUUID()}`);
const { fetchOracleCardData } = (await import("../../deck-kit/lib/fetch.mjs")) as unknown as {
  fetchOracleCardData: (options: {
    dataDir: string;
    headers: Record<string, string>;
    only?: string[];
    signal?: AbortSignal;
    log?: (message: string) => void;
    warn?: (message: string) => void;
  }) => Promise<Array<{ source: string; status: string }>>;
};

export type BundledDeckKitBuildResult = {
  folder: string;
  manifest: BundledDeckKitManifest;
  decksBySource: Record<string, number>;
};

/** Packs the deck-builder data into `<catalogFolder>/deck-kit`, refusing to replace one. */
export async function buildBundledDeckKitBundle({
  catalogFolder,
  now,
  fetchData = fetchOracleCardData,
}: {
  catalogFolder: string;
  now?: Date;
  /** Test seam: replaces the network fetch while keeping the packing path. */
  fetchData?: typeof fetchOracleCardData;
}): Promise<BundledDeckKitBuildResult> {
  const folder = resolve(catalogFolder);
  const catalogInfo = await lstat(folder).catch(() => undefined);
  assert(catalogInfo?.isDirectory(), `${folder} is not an existing bundled-catalog folder`);
  const output = join(folder, bundledDeckKitFolder);
  const existing = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  assert(!existing, `${output} already exists; refuse to replace it`);
  const work = join(repoRoot, ".local", `deck-kit-bundle-build-${randomUUID()}`);
  const dataDir = join(work, "data");
  const partial = `${output}.partial-${randomUUID()}`;
  const started = Date.now();
  const log = (stage: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${stage}`);
  try {
    await mkdir(dataDir, { recursive: true });
    const rows = await fetchData({
      dataDir,
      headers: { "User-Agent": SCRYFALL_USER_AGENT, Accept: "application/json" },
      only: ["cards", "refs"],
      log,
      warn: (message) => console.warn(message),
    });
    for (const source of ["cards", "refs"]) {
      const row = rows.find((entry) => entry.source === source);
      assert.equal(row?.status, "updated", `Bundled deck-builder ${source} was not updated`);
    }
    const oracleTags = await lstat(join(dataDir, "oracle-tags.json")).catch(() => undefined);
    assert(!oracleTags, "Bundled deck-builder data must not include Tagger role tags");
    const metaPath = join(dataDir, "meta.json");
    const refsPath = join(dataDir, "refs.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    const refs = JSON.parse(await readFile(refsPath, "utf8")) as Record<string, unknown>;
    stripDeckKitLocalPaths(meta, refs);
    await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    await writeFile(refsPath, `${JSON.stringify(refs)}\n`, "utf8");
    const manifest = await packBundledDeckKit({ sourceDirectory: dataDir, output: partial, ...(now ? { now } : {}) });
    await rename(partial, output);
    const decks = (refs.decks as Array<{ source?: string }> | undefined) ?? [];
    const decksBySource: Record<string, number> = {};
    for (const deck of decks) decksBySource[deck.source ?? "unknown"] = (decksBySource[deck.source ?? "unknown"] ?? 0) + 1;
    const { cards, refs: refsFile, meta: metaFile } = manifest.files;
    log(
      `packed ${output}: cards ${cards.compressedSize} bytes from ${cards.size}, refs ${refsFile.compressedSize} bytes from ${refsFile.size}, meta ${metaFile.size} bytes; decks ${JSON.stringify(decksBySource)}`,
    );
    return { folder: output, manifest, decksBySource };
  } finally {
    await rm(work, { recursive: true, force: true });
    await rm(partial, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const catalogFolder = resolve(repoRoot, process.argv[2] ?? join(".local", "bundled-catalog"));
  const result = await buildBundledDeckKitBundle({ catalogFolder });
  console.log(JSON.stringify({ folder: result.folder, decksBySource: result.decksBySource }));
}
