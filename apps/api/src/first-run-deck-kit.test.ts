import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { catalogStatusResponseSchema } from "@mtg-tool/shared";
import { afterEach, expect, it, vi } from "vitest";
import * as deckKitData from "../../../packages/deck-kit/lib/data.mjs";
import { packBundledDeckKit, validateBundledDeckKitContent } from "../../../packages/data/scripts/deck-kit-bundle.js";
import { buildApp } from "./app.js";
import type { FirstRunStoreRequest } from "./maintenance.js";

const CARD_SCHEMA_VERSION = (deckKitData as typeof deckKitData & { CARD_SCHEMA_VERSION: number }).CARD_SCHEMA_VERSION;
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    const owned = relative(resolve(tmpdir()), resolve(root));
    assert(owned && !owned.startsWith(`..${sep}`) && !owned.includes(sep) && owned.startsWith("mtg-api-first-deck-"));
    await rm(root, { recursive: true, force: true });
  }
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "mtg-api-first-deck-"));
  roots.push(root);
  const bundleDirectory = join(root, "resources", "catalog-bundle");
  await mkdir(bundleDirectory, { recursive: true });
  return { root, bundleDirectory };
}

async function authoredDeckKit(source: string) {
  await mkdir(source, { recursive: true });
  await writeFile(
    join(source, "cards.json"),
    `${JSON.stringify([{ oracle_id: "fixture-1", name: "Fixture Captain" }])}\n`,
  );
  const refs = {
    fetched_at: "2026-12-28T00:00:01.000Z",
    sources: { precons: { source: "MTGJSON", count: 0 } },
    decks: [],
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
    refs: { fetched_at: "2026-12-28T00:00:01.000Z", decks: 0, cedh: 0, bytes: 1 },
    forge_lists: null,
    forge_refs: null,
  };
  validateBundledDeckKitContent({
    cardsText: await readFile(join(source, "cards.json"), "utf8"),
    refsText: JSON.stringify(refs),
    metaText: JSON.stringify(meta),
  });
  await writeFile(join(source, "refs.json"), `${JSON.stringify(refs)}\n`);
  await writeFile(join(source, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
}

async function fakeStore(request: FirstRunStoreRequest) {
  const store = join(request.root, "store");
  await mkdir(store, { recursive: true });
  await mkdir(join(request.root, "backups"), { recursive: true });
  await mkdir(join(request.root, "media"), { recursive: true });
  const checkpoint = join(store, "initialization.json");
  const bytes = Buffer.from(
    `${JSON.stringify({ format: "mtg-tool-catalog-store-v1", controlFormat: "composition-facts-named-collections-registered-decks-v1", stage: "initialized-pending-legacy-activation" }, null, 2)}\n`,
  );
  await writeFile(checkpoint, bytes);
  const selection = (await import(new URL("../../../scripts/application-selection.mjs", import.meta.url).href)) as {
    writeApplicationSelection(repoRoot: string, selection: unknown): Promise<unknown>;
  };
  await selection.writeApplicationSelection(request.repoRoot, {
    format: "mtg-tool-application-selection-v1",
    checkpoint: { path: checkpoint, sha256: createHash("sha256").update(bytes).digest("hex") },
    backupDirectory: join(request.root, "backups"),
    mediaDirectory: join(request.root, "media"),
  });
  return { checkpoint, checkpointSha256: createHash("sha256").update(bytes).digest("hex"), timings: { total: 1 } };
}

async function waitForSucceeded(app: Awaited<ReturnType<typeof buildApp>>) {
  await vi.waitFor(
    async () => {
      const response = await app.inject("/api/catalog/status");
      expect(response.json().refresh).toMatchObject({ state: "succeeded", origin: "included" });
    },
    { timeout: 30_000 },
  );
  return catalogStatusResponseSchema.parse((await app.inject("/api/catalog/status")).json()).refresh;
}

it("places the installer's deck-kit data before the database step and reports the included origin", async () => {
  const { root, bundleDirectory } = await workspace();
  const source = join(root, "source-kit");
  await authoredDeckKit(source);
  const manifest = await packBundledDeckKit({
    sourceDirectory: source,
    output: join(bundleDirectory, "deck-kit"),
    now: new Date("2026-12-29T00:00:00.000Z"),
  });
  const dataDir = join(root, ".local", "deck-kit");
  const build = vi.fn(fakeStore);
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const app = await buildApp({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    deckKitCardDataDir: dataDir,
    firstRun: { repoRoot: root, bundleDirectory, build },
    serveWeb: false,
    imageCacheDirectory: false,
  });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const refresh = await waitForSucceeded(app);
    expect(refresh).toMatchObject({ origin: "included", state: "succeeded" });
    expect(refresh.snapshotId).toBeUndefined();
    expect(refresh.deckData).toBeUndefined();
    expect(build).toHaveBeenCalledTimes(1);
    expect(await readdir(dataDir).then((names) => names.sort())).toEqual(["cards.json", "meta.json", "refs.json"]);
    expect(await readFile(join(dataDir, "cards.json"))).toEqual(await readFile(join(source, "cards.json")));
    expect(await readFile(join(dataDir, "refs.json"))).toEqual(await readFile(join(source, "refs.json")));
    expect(manifest.files.cards.compressedSize).toBeGreaterThan(0);
  } finally {
    log.mockRestore();
    await app.close();
  }
});

it("still runs the database step when placing the deck-kit data fails", async () => {
  const { root, bundleDirectory } = await workspace();
  const source = join(root, "source-kit");
  await authoredDeckKit(source);
  const kitDirectory = join(bundleDirectory, "deck-kit");
  await packBundledDeckKit({ sourceDirectory: source, output: kitDirectory });
  const cardsPath = join(kitDirectory, "cards.json.gz");
  const bytes = await readFile(cardsPath);
  bytes[bytes.length >> 1] = bytes[bytes.length >> 1]! ^ 0xff;
  await writeFile(cardsPath, bytes);
  const dataDir = join(root, ".local", "deck-kit");
  const build = vi.fn(fakeStore);
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const app = await buildApp({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    deckKitCardDataDir: dataDir,
    firstRun: { repoRoot: root, bundleDirectory, build },
    serveWeb: false,
    imageCacheDirectory: false,
  });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const refresh = await waitForSucceeded(app);
    expect(refresh.deckData).toEqual({ state: "failed" });
    expect(build).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("bundled deck-builder data"), expect.anything());
    await expect(lstat(join(dataDir, "cards.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(dataDir).catch(() => [])).toEqual([]);
  } finally {
    info.mockRestore();
    error.mockRestore();
    await app.close();
  }
});

it("quietly accepts an older bundle with no deck-kit folder", async () => {
  const { root, bundleDirectory } = await workspace();
  const dataDir = join(root, ".local", "deck-kit");
  const build = vi.fn(fakeStore);
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const app = await buildApp({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    deckKitCardDataDir: dataDir,
    firstRun: { repoRoot: root, bundleDirectory, build },
    serveWeb: false,
    imageCacheDirectory: false,
  });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const refresh = await waitForSucceeded(app);
    expect(refresh.deckData).toEqual({ state: "failed" });
    expect(build).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    await expect(lstat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    info.mockRestore();
    error.mockRestore();
    await app.close();
  }
});
