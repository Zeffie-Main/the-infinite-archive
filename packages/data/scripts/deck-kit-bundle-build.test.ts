import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import * as deckKitData from "../../deck-kit/lib/data.mjs";
import { unpackBundledDeckKit } from "./deck-kit-bundle.js";

const CARD_SCHEMA_VERSION = (deckKitData as typeof deckKitData & { CARD_SCHEMA_VERSION: number }).CARD_SCHEMA_VERSION;
const originalForgeHome = process.env.FORGE_HOME;
let module: typeof import("./deck-kit-bundle-build.js") | undefined;
async function buildModule() {
  module ??= await import("./deck-kit-bundle-build.js");
  return module;
}
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
afterAll(() => {
  if (originalForgeHome === undefined) delete process.env.FORGE_HOME;
  else process.env.FORGE_HOME = originalForgeHome;
});

async function callContext() {
  const root = await mkdtemp(join(tmpdir(), "mtg-deck-kit-build-"));
  roots.push(root);
  const catalogFolder = join(root, "catalog-bundle");
  await mkdir(catalogFolder, { recursive: true });
  return { root, catalogFolder };
}

const refs = {
  fetched_at: "2026-12-28T00:00:01.000Z",
  sources: {
    pfirpfel: { url: "https://example.test/tar.gz", licence: "CC BY 4.0", credit: "Michael Kuenzli", count: 1 },
    precons: { source: "MTGJSON", count: 1 },
    forge_precons: { path: "C:\\Users\\fixture\\Desktop\\Forge\\res\\quest\\commanderprecons", licence: "GPL-3.0", count: 0 },
  },
  decks: [
    { source: "pfirpfel", name: "One", file: "paper/One.txt", commanders: ["Commander"], cards: [{ name: "Sol Ring", quantity: 1 }] },
    { source: "precons", name: "Two", file: "Two.json", commanders: ["Commander"], cards: [{ name: "Sol Ring", quantity: 1 }] },
  ],
  cedh: [],
};
const meta = {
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
      forge_precons: { path: "C:\\Users\\fixture\\Desktop\\Forge\\res\\quest\\commanderprecons", licence: "GPL-3.0", count: 0 },
    },
    file: "C:\\Users\\fixture\\.local\\deck-kit\\refs.json",
    decks: 2,
    cedh: 0,
    bytes: 1,
  },
  forge_lists: null,
  forge_refs: null,
};

async function writeFetched(dataDir: string) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "cards.json"), `${JSON.stringify([{ oracle_id: "fixture-1", name: "Fixture Captain" }])}\n`);
  await writeFile(join(dataDir, "refs.json"), `${JSON.stringify(refs)}\n`);
  await writeFile(join(dataDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
}

type FetchOptions = { dataDir: string; headers: Record<string, string>; only?: string[] };
type FetchRow = { source: string; status: string };

describe("bundled deck-kit build command", () => {
  it("calls the kit fetch with only cards and refs, FORGE_HOME absent, strips paths and packs", async () => {
    const { buildBundledDeckKitBundle } = await buildModule();
    const { root, catalogFolder } = await callContext();
    const calls: FetchOptions[] = [];
    const fetchData = async (options: FetchOptions): Promise<FetchRow[]> => {
      calls.push(options);
      expect(options.only).toEqual(["cards", "refs"]);
      expect(options.headers["User-Agent"]).toContain("TheInfiniteArchive");
      expect(existsSync(process.env.FORGE_HOME!)).toBe(false);
      await writeFetched(options.dataDir);
      return [
        { source: "cards", status: "updated" },
        { source: "refs", status: "updated" },
      ];
    };
    const result = await buildBundledDeckKitBundle({
      catalogFolder,
      fetchData: fetchData as never,
      now: new Date("2026-12-29T00:00:00.000Z"),
    });
    expect(calls).toHaveLength(1);
    expect(result.folder).toBe(join(catalogFolder, "deck-kit"));
    expect(result.decksBySource).toEqual({ pfirpfel: 1, precons: 1 });
    expect(result.manifest.format).toBe("mtg-tool-bundled-deck-kit-v1");
    expect(result.manifest.builtAt).toBe("2026-12-29T00:00:00.000Z");
    expect(await readdir(result.folder).then((names) => names.sort())).toEqual([
      "cards.json.gz",
      "manifest.json",
      "meta.json",
      "refs.json.gz",
    ]);
    const unpacked = join(root, "unpacked");
    await unpackBundledDeckKit(result.folder, unpacked);
    const writtenMeta = JSON.parse(await readFile(join(unpacked, "meta.json"), "utf8")) as Record<string, unknown>;
    const writtenRefs = JSON.parse(await readFile(join(unpacked, "refs.json"), "utf8")) as Record<string, unknown>;
    expect(writtenMeta.refs).not.toHaveProperty("file");
    expect(JSON.stringify(writtenMeta)).not.toContain("fixture\\");
    expect(JSON.stringify(writtenRefs)).not.toContain("fixture\\");
    expect(existsSync(join(catalogFolder, "deck-kit", "oracle-tags.json"))).toBe(false);
  });

  it("refuses to replace an existing deck-kit folder before fetching", async () => {
    const { buildBundledDeckKitBundle } = await buildModule();
    const { catalogFolder } = await callContext();
    await mkdir(join(catalogFolder, "deck-kit"));
    let called = false;
    await expect(
      buildBundledDeckKitBundle({
        catalogFolder,
        fetchData: (async () => {
          called = true;
          return [];
        }) as never,
      }),
    ).rejects.toThrow(/already exists/u);
    expect(called).toBe(false);
    await lstat(join(catalogFolder, "deck-kit"));
  });

  it.each(["cards", "refs"] as const)("fails when %s was not updated", async (failed) => {
    const { buildBundledDeckKitBundle } = await buildModule();
    const { catalogFolder } = await callContext();
    await expect(
      buildBundledDeckKitBundle({
        catalogFolder,
        fetchData: (async (options: { dataDir: string }): Promise<FetchRow[]> => {
          await writeFetched(options.dataDir);
          return [
            { source: "cards", status: failed === "cards" ? "kept" : "updated" },
            { source: "refs", status: failed === "refs" ? "missing" : "updated" },
          ];
        }) as never,
      }),
    ).rejects.toThrow(new RegExp(`${failed} was not updated`, "u"));
    await expect(lstat(join(catalogFolder, "deck-kit"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
