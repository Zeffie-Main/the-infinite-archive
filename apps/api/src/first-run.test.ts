import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { CatalogRefreshReport, ScryfallBulkItem } from "@mtg-tool/data";
import { apiHealthSchema, catalogStatusResponseSchema } from "@mtg-tool/shared";
import { afterEach, expect, it, vi } from "vitest";
import {
  unsealOwnedWindowsDirectory,
  unsealOwnedWindowsFile,
} from "../../../packages/data/scripts/catalog-conversion-safety.js";
import { buildApp, type BuildAppOptions, sendFirstRunComplete } from "./app.js";
import { createFirstRunStoreBuilder, type FirstRunStoreBuild, type FirstRunStoreRequest } from "./maintenance.js";

const roots: string[] = [];
// A test that configures MTG_TOOL_DATA_ROOT keeps its sealed stores there.
const dataRoots: string[] = [];
async function releaseSealedFirstRunStores(directory: string) {
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (!name.startsWith("first-run-")) continue;
    const components = join(directory, name, "store", "components");
    try {
      unsealOwnedWindowsFile(join(components, "legacy-catalog.sqlite"));
      unsealOwnedWindowsDirectory(components);
    } catch {
      // The fake builder and refused attempts leave no real store.
    }
  }
}
afterEach(async () => {
  for (const dataRoot of dataRoots.splice(0)) await releaseSealedFirstRunStores(dataRoot);
  for (const root of roots.splice(0)) {
    const owned = relative(resolve(tmpdir()), resolve(root));
    assert(owned && !owned.startsWith(`..${sep}`) && !owned.includes(sep) && owned.startsWith("mtg-api-first-run-"));
    await releaseSealedFirstRunStores(join(root, ".local"));
    await rm(root, { recursive: true, force: true });
  }
});

const checkpointFormat = "composition-facts-named-collections-registered-decks-v1";

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "mtg-api-first-run-"));
  roots.push(root);
  const archive = gzipSync(
    await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url)),
  );
  const archivePath = join(root, "download.jsonl.gz");
  await writeFile(archivePath, archive);
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  const bulkItem: ScryfallBulkItem = {
    id: "40000000-0000-4000-8000-000000000435",
    type: "all_cards",
    name: "Authored first-run fixture",
    updated_at: "2026-11-06T00:00:00.000Z",
    compressed_size: archive.length,
    jsonl_download_uri: "https://data.scryfall.io/never-requested-first-run-fixture.gz",
  };
  const report = {
    outcome: "network-refresh",
    bulkItem,
    rawArchivePath: archivePath,
    staging: null,
    activation: { snapshotId: "2931d527-33a1-4983-a76e-17578f6050f4", contentSha256: archiveSha256 },
  } as unknown as CatalogRefreshReport;
  return { root, archivePath, bulkItem, report };
}

/** A checkpoint is all the selection writer validates; the data test builds a real store. */
async function fakeStore(request: FirstRunStoreRequest) {
  const store = join(request.root, "store");
  await mkdir(store, { recursive: true });
  await mkdir(join(request.root, "backups"), { recursive: true });
  await mkdir(join(request.root, "media"), { recursive: true });
  const checkpoint = join(store, "initialization.json");
  const bytes = Buffer.from(
    `${JSON.stringify({ format: "mtg-tool-catalog-store-v1", controlFormat: checkpointFormat, stage: "initialized-pending-legacy-activation" }, null, 2)}\n`,
  );
  await writeFile(checkpoint, bytes);
  const checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
  const refreshConfiguration = join(request.root, "refresh-configuration.json");
  const refreshBytes = Buffer.from("{}\n");
  await writeFile(refreshConfiguration, refreshBytes);
  const selection = (await import(new URL("../../../scripts/application-selection.mjs", import.meta.url).href)) as {
    writeApplicationSelection(repoRoot: string, selection: unknown): Promise<unknown>;
  };
  await selection.writeApplicationSelection(request.repoRoot, {
    format: "mtg-tool-application-selection-v1",
    checkpoint: { path: checkpoint, sha256: checkpointSha256 },
    backupDirectory: join(request.root, "backups"),
    mediaDirectory: join(request.root, "media"),
    refreshConfiguration: {
      path: refreshConfiguration,
      sha256: createHash("sha256").update(refreshBytes).digest("hex"),
    },
  });
  return { checkpoint, checkpointSha256, timings: { total: 1 } };
}

async function start(options: Omit<BuildAppOptions, "serveWeb" | "imageCacheDirectory">) {
  const app = await buildApp({ ...options, serveWeb: false, imageCacheDirectory: false });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" };
  const health = apiHealthSchema.parse(await (await fetch(`${base}/api/health`, { headers })).json());
  const writes = { ...headers, "x-mtg-tool-write-token": health.writeToken, "content-type": "application/json" };
  return { app, base, headers, writes };
}

async function settledRefresh(base: string, headers: Record<string, string>) {
  for (let attempt = 0; attempt < 1800; attempt++) {
    const status = catalogStatusResponseSchema.parse(
      await (await fetch(`${base}/api/catalog/status`, { headers })).json(),
    );
    if (status.refresh.state !== "running") return status.refresh;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("Refresh did not settle");
}

it("refuses writes, then creates and selects the store after the first download", async () => {
  const { root, report } = await workspace();
  const build = vi.fn(fakeStore);
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build },
    refreshRunner: async () => report,
  });
  try {
    const health = apiHealthSchema.parse(await (await fetch(`${base}/api/health`, { headers })).json());
    expect(health.catalog).toBeNull();

    for (const [path, body] of [
      ["/api/collection/named/collections", { name: "First binder" }],
      ["/api/decks", { name: "First deck" }],
      ["/api/wishlists", { name: "First wishlist" }],
    ] as const) {
      const response = await fetch(`${base}${path}`, { method: "POST", headers: writes, body: JSON.stringify(body) });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "first-run-catalog-required" });
    }

    const started = await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" });
    expect(started.status).toBe(202);
    expect((await settledRefresh(base, headers)).state).toBe("succeeded");
    expect(build).toHaveBeenCalledTimes(1);
    expect(build.mock.calls[0]?.[0].legacyCatalogPath).toBe(join(root, ".local", "catalog", "catalog.sqlite"));
    expect(log).toHaveBeenCalledWith('first-run timings {"total":1}');

    const selectionPath = join(root, ".local", "application-selection.json");
    const selection = JSON.parse(await readFile(selectionPath, "utf8")) as {
      checkpoint: { path: string };
      backupDirectory: string;
      refreshConfiguration: { path: string; sha256: string };
    };
    const attemptRoot = dirname(dirname(selection.checkpoint.path));
    expect(attemptRoot.startsWith(join(root, ".local", "first-run-"))).toBe(true);
    expect(selection.checkpoint.path).toBe(join(attemptRoot, "store", "initialization.json"));
    expect(selection.backupDirectory).toBe(join(attemptRoot, "backups"));
    expect(selection.refreshConfiguration.path).toBe(join(attemptRoot, "refresh-configuration.json"));
    expect(selection.refreshConfiguration.sha256).toMatch(/^[a-f0-9]{64}$/u);
    // The running process still reports the legacy store as having no catalog.
    expect(apiHealthSchema.parse(await (await fetch(`${base}/api/health`, { headers })).json()).catalog).toBeNull();

    // Once the selection is published this process must restart; no legacy refresh
    // or write may run against the store it still holds open.
    const bytes = await readFile(selectionPath);
    for (const [path, body] of [
      ["/api/catalog/refresh", {}],
      ["/api/collection/named/collections", { name: "After restart only" }],
    ] as const) {
      const refused = await fetch(`${base}${path}`, { method: "POST", headers: writes, body: JSON.stringify(body) });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ code: "first-run-restart-required" });
    }
    expect(build).toHaveBeenCalledTimes(1);
    expect(await readFile(selectionPath)).toEqual(bytes);
  } finally {
    log.mockRestore();
    await app.close();
  }
});

it("finishes when a concurrent attempt published the selection first", async () => {
  const { root, report } = await workspace();
  const build = vi.fn(async (request: FirstRunStoreRequest) => {
    await fakeStore(request);
    throw new Error("lost the exclusive publish race");
  });
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build },
    refreshRunner: async () => report,
  });
  try {
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    expect((await settledRefresh(base, headers)).state).toBe("succeeded");
    const selection = JSON.parse(await readFile(join(root, ".local", "application-selection.json"), "utf8")) as {
      checkpoint: { path: string };
    };
    expect(selection.checkpoint.path.startsWith(join(root, ".local", "first-run-"))).toBe(true);
  } finally {
    await app.close();
  }
});

/** Runs the production builder CLI in its required URI-enabled process. */
async function buildInChild(request: FirstRunStoreRequest): Promise<FirstRunStoreBuild> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const directory = join(request.root, "..", "cli");
  await mkdir(directory, { recursive: true });
  const requestPath = join(directory, "request.json");
  const resultPath = join(directory, "result.json");
  await writeFile(requestPath, `${JSON.stringify(request)}\n`);
  const child = spawn(
    process.execPath,
    [
      join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs"),
      join(repoRoot, "packages", "data", "scripts", "catalog-production-application.ts"),
      "first-run",
      requestPath,
      resultPath,
    ],
    { env: { ...process.env, SQLITE_USE_URI: "1" }, stdio: "ignore", windowsHide: true },
  );
  const code = await new Promise<number | null>((done, fail) => {
    child.once("error", fail);
    child.once("exit", (exitCode) => done(exitCode));
  });
  const result = JSON.parse(await readFile(resultPath, "utf8")) as FirstRunStoreBuild & { error?: string };
  if (result.error) throw new Error(result.error);
  if (code !== 0) throw new Error(`First-run builder exited with code ${code ?? "unknown"}`);
  return result;
}

// The real builder runs the Windows-only conversion and native ACL sealing; the injected-builder paths run everywhere.
const windowsOnly = process.platform === "win32" ? it : it.skip;

windowsOnly("builds and selects a current store from the downloaded fixture", async () => {
  const { root, report } = await workspace();
  const options = {
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build: buildInChild },
    refreshRunner: async () => report,
  };
  let running = await start(options);
  try {
    expect(
      (await fetch(`${running.base}/api/catalog/refresh`, { method: "POST", headers: running.writes, body: "{}" }))
        .status,
    ).toBe(202);
    expect((await settledRefresh(running.base, running.headers)).state).toBe("succeeded");
    const selectionModule = (await import(
      new URL("../../../scripts/application-selection.mjs", import.meta.url).href
    )) as {
      readApplicationSelection(repoRoot: string): Promise<{
        checkpoint: { path: string; sha256: string };
        backupDirectory: string;
        mediaDirectory: string;
        refreshConfiguration: { path: string; sha256: string };
      }>;
    };
    const selection = await selectionModule.readApplicationSelection(root);
    const attemptRoot = dirname(dirname(selection.checkpoint.path));
    expect(attemptRoot.startsWith(join(root, ".local", "first-run-"))).toBe(true);
    expect(selection.checkpoint.path).toBe(join(attemptRoot, "store", "initialization.json"));
    expect(selection.checkpoint.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(selection.backupDirectory).toBe(join(attemptRoot, "backups"));
    expect(selection.mediaDirectory).toBe(join(attemptRoot, "media"));
    expect(selection.refreshConfiguration.path).toBe(join(attemptRoot, "refresh-configuration.json"));
    expect(selection.refreshConfiguration.sha256).toMatch(/^[a-f0-9]{64}$/u);

    // A restarted first run adopts the completed store whose selection was removed:
    // it republishes the selection without rebuilding and leaves the store intact.
    const storeRoot = join(attemptRoot, "store");
    await running.app.close();
    await rm(join(root, ".local", "application-selection.json"), { force: true });
    running = await start(options);
    expect(
      (await fetch(`${running.base}/api/catalog/refresh`, { method: "POST", headers: running.writes, body: "{}" }))
        .status,
    ).toBe(202);
    expect((await settledRefresh(running.base, running.headers)).state).toBe("succeeded");
    const adopted = await selectionModule.readApplicationSelection(root);
    expect(adopted.checkpoint.path).toBe(selection.checkpoint.path);
    expect(adopted.checkpoint.sha256).toBe(selection.checkpoint.sha256);
    expect((await readFile(join(storeRoot, "user.sqlite"))).length).toBeGreaterThan(0);
    // The restarted process now refuses further work until another restart.
    const refused = await fetch(`${running.base}/api/catalog/refresh`, {
      method: "POST",
      headers: running.writes,
      body: "{}",
    });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: "first-run-restart-required" });
  } finally {
    await running.app.close();
  }
});

windowsOnly("keeps first-run data under MTG_TOOL_DATA_ROOT and leaves the checkout untouched", async () => {
  const { root, report } = await workspace();
  const dataRoot = join(root, "data-root");
  dataRoots.push(dataRoot);
  const checkoutLocal = join(root, ".local");
  await mkdir(checkoutLocal, { recursive: true });
  await writeFile(join(checkoutLocal, "keep.txt"), "keep\n");
  const before = (await readdir(checkoutLocal)).sort();
  const selectionModule = (await import(
    new URL("../../../scripts/application-selection.mjs", import.meta.url).href
  )) as {
    dataDirectory(repoRoot: string, environment?: NodeJS.ProcessEnv): string;
    readApplicationSelection(repoRoot: string): Promise<{
      checkpoint: { path: string };
      backupDirectory: string;
      mediaDirectory: string;
    }>;
  };
  const previous = process.env.MTG_TOOL_DATA_ROOT;
  process.env.MTG_TOOL_DATA_ROOT = dataRoot;
  let running: Awaited<ReturnType<typeof start>> | undefined;
  try {
    // The default database and media folders index.ts derives from the data root.
    const dataRootPath = selectionModule.dataDirectory(root);
    running = await start({
      catalogDatabasePath: join(dataRootPath, "catalog", "catalog.sqlite"),
      firstRun: { repoRoot: root, build: buildInChild },
      refreshRunner: async () => report,
    });
    expect(
      (await fetch(`${running.base}/api/catalog/refresh`, { method: "POST", headers: running.writes, body: "{}" }))
        .status,
    ).toBe(202);
    expect((await settledRefresh(running.base, running.headers)).state).toBe("succeeded");
    const selection = await selectionModule.readApplicationSelection(root);
    const attemptRoot = dirname(dirname(selection.checkpoint.path));
    expect(attemptRoot.startsWith(join(dataRoot, "first-run-"))).toBe(true);
    expect(selection.backupDirectory).toBe(join(attemptRoot, "backups"));
    expect(selection.mediaDirectory).toBe(join(attemptRoot, "media"));
    // The selection, store and legacy catalog are all under the configured root.
    expect(JSON.parse(await readFile(join(dataRoot, "application-selection.json"), "utf8")).checkpoint.path).toBe(
      selection.checkpoint.path,
    );
    expect(await readdir(join(dataRoot, "catalog"))).toContain("catalog.sqlite");
    // The checkout's .local listing is unchanged before and after the download.
    expect((await readdir(checkoutLocal)).sort()).toEqual(before);
  } finally {
    await running?.app.close();
    if (previous === undefined) delete process.env.MTG_TOOL_DATA_ROOT;
    else process.env.MTG_TOOL_DATA_ROOT = previous;
  }
});

windowsOnly("cancels mid-build without leaving an attempt or selection", async () => {
  const { root, report } = await workspace();
  const toolchainRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build: createFirstRunStoreBuilder({ repoRoot: root, toolchainRoot }) },
    refreshRunner: async () => report,
  });
  try {
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    // Wait until the builder has created its own attempt and started staging, and
    // until its per-attempt build directory exists. The old shared "first-run-build"
    // name must not satisfy either check.
    let attemptRoot: string | undefined;
    let buildRoot: string | undefined;
    for (let attempt = 0; attempt < 800; attempt++) {
      for (const name of await readdir(join(root, ".local")).catch(() => [] as string[])) {
        if (/^\.first-run-build-[0-9a-f-]{36}$/u.test(name)) buildRoot = join(root, ".local", name);
        if (!name.startsWith("first-run-")) continue;
        const candidate = join(root, ".local", name);
        try {
          await readFile(join(candidate, "staging.sqlite"));
          attemptRoot = candidate;
        } catch {
          // Not writing attempt files yet.
        }
      }
      if (attemptRoot && buildRoot) break;
      await new Promise((done) => setTimeout(done, 25));
    }
    expect(attemptRoot).toBeDefined();
    expect(buildRoot).toBeDefined();
    expect(await readdir(join(root, ".local"))).not.toContain("first-run-build");
    expect(
      (await fetch(`${base}/api/catalog/refresh/cancel`, { method: "POST", headers: writes, body: "{}" })).status,
    ).toBe(202);
    expect((await settledRefresh(base, headers)).state).toBe("cancelled");
    expect((await readdir(join(root, ".local"))).filter((name) => name.startsWith("first-run-"))).toEqual([]);
    expect((await readdir(join(root, ".local"))).filter((name) => name.startsWith(".first-run-build-"))).toEqual([]);
    expect(await readdir(join(root, ".local"))).not.toContain("first-run-build");
    await expect(readFile(join(root, ".local", "application-selection.json"))).rejects.toThrow();
  } finally {
    await app.close();
  }
});

windowsOnly("leaves a pre-existing attempt root intact when the subprocess cannot claim it", async () => {
  const { root, archivePath, bulkItem, report } = await workspace();
  const attempt = join(root, ".local", "first-run-unclaimed");
  await mkdir(attempt, { recursive: true });
  await writeFile(join(attempt, "keep.txt"), "unclaimed");
  const toolchainRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const build = createFirstRunStoreBuilder({ repoRoot: root, toolchainRoot });
  await expect(
    build({
      repoRoot: root,
      root: attempt,
      archivePath,
      archiveSha256: report.activation.contentSha256,
      bulkItem,
      retrievedAt: new Date().toISOString(),
    }),
  ).rejects.toThrow(/EEXIST/u);
  expect(await readFile(join(attempt, "keep.txt"), "utf8")).toBe("unclaimed");
});

it("keeps no selection and names the cause when the store cannot be built", async () => {
  const { root, report } = await workspace();
  const build = vi.fn(async () => {
    throw new Error("Not enough free disk space for the store");
  });
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build },
    refreshRunner: async () => report,
  });
  try {
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    const refresh = await settledRefresh(base, headers);
    expect(refresh.state).toBe("failed");
    expect(refresh.error).toContain("Not enough free disk space");
    await expect(readFile(join(root, ".local", "application-selection.json"))).rejects.toThrow();
    // The notice keeps its first-run state, so the user can retry.
    expect(apiHealthSchema.parse(await (await fetch(`${base}/api/health`, { headers })).json()).catalog).toBeNull();
  } finally {
    await app.close();
  }
});

it("selects the store from the bundled card data at start with no download", async () => {
  const { root, report } = await workspace();
  const bundleDirectory = join(root, "catalog-bundle");
  const build = vi.fn(fakeStore);
  const refreshRunner = vi.fn(async () => report);
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build, bundleDirectory },
    refreshRunner,
  });
  try {
    const refresh = await settledRefresh(base, headers);
    expect(refresh.state).toBe("succeeded");
    expect(build).toHaveBeenCalledTimes(1);
    const request = build.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(request.bundleDirectory).toBe(bundleDirectory);
    expect(request.archivePath).toBeUndefined();
    expect(refreshRunner).not.toHaveBeenCalled();
    await readFile(join(root, ".local", "application-selection.json"), "utf8");
    // As after a download, the process must restart onto the new store before any write.
    const refused = await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: "first-run-restart-required" });
  } finally {
    log.mockRestore();
    await app.close();
  }
});

it("falls back to the download when the bundled card data cannot be used", async () => {
  const { root, report } = await workspace();
  const bundleDirectory = join(root, "catalog-bundle");
  const build = vi.fn(async (request: FirstRunStoreRequest) => {
    if ("bundleDirectory" in request) throw new Error("A bundled card data file failed its hash check");
    return fakeStore(request);
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build, bundleDirectory },
    refreshRunner: async () => report,
  });
  try {
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(await settledRefresh(base, headers)).toMatchObject({ state: "failed", origin: "included" });
    await expect(readFile(join(root, ".local", "application-selection.json"))).rejects.toThrow();
    // The notice keeps its download button and it still builds the store.
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    expect((await settledRefresh(base, headers)).state).toBe("succeeded");
    expect(build.mock.calls.map(([request]) => "bundleDirectory" in request)).toEqual([true, false]);
    await readFile(join(root, ".local", "application-selection.json"), "utf8");
  } finally {
    error.mockRestore();
    log.mockRestore();
    await app.close();
  }
});

/** A fake toolchain for driving createFirstRunStoreBuilder's real result parser. */
async function fakeBuilderToolchain(root: string, cli: string): Promise<string> {
  const toolchain = join(root, "fake-toolchain");
  await mkdir(join(toolchain, "node_modules", "tsx", "dist"), { recursive: true });
  await mkdir(join(toolchain, "packages", "data", "scripts"), { recursive: true });
  await writeFile(join(toolchain, "packages", "data", "scripts", "catalog-production-application.ts"), cli);
  await writeFile(join(toolchain, "node_modules", "tsx", "dist", "loader.mjs"), "// fake\n");
  return toolchain;
}

it("names a discarded store through the real builder result parser", async () => {
  const { root, report } = await workspace();
  // Drive the real parser: a fake toolchain writes the result file it reads.
  const toolchain = await fakeBuilderToolchain(
    root,
    `import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] !== "first-run") process.exit(0);
const request = JSON.parse(readFileSync(args.at(-2), "utf8"));
const resultPath = args.at(-1);
const store = join(request.root, "store");
mkdirSync(store, { recursive: true });
const checkpoint = join(store, "initialization.json");
const bytes = Buffer.from(${JSON.stringify(`${JSON.stringify({ format: "mtg-tool-catalog-store-v1", controlFormat: checkpointFormat }, null, 2)}\n`)});
writeFileSync(checkpoint, bytes);
writeFileSync(resultPath, JSON.stringify({
  checkpoint,
  checkpointSha256: createHash("sha256").update(bytes).digest("hex"),
  discardedUnhealthyStore: "A previous first-run store was discarded as unhealthy",
}));
`,
  );
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: {
      repoRoot: root,
      build: createFirstRunStoreBuilder({ repoRoot: root, toolchainRoot: toolchain }),
    },
    refreshRunner: async () => report,
  });
  try {
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    const refresh = await settledRefresh(base, headers);
    expect(refresh.state).toBe("failed");
    expect(refresh.error).toContain("A previous first-run store was discarded as unhealthy");
    expect(refresh.error).toContain("published no application selection");
  } finally {
    await app.close();
  }
});

it("carries the discard cause out of a non-zero builder exit", async () => {
  const { root, report } = await workspace();
  const toolchain = await fakeBuilderToolchain(
    root,
    `import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== "first-run") process.exit(0);
writeFileSync(args.at(-1), JSON.stringify({
  error: "fresh store build failed. A previous first-run store was discarded as unhealthy",
  discardedUnhealthyStore: "A previous first-run store was discarded as unhealthy",
}));
process.exit(1);
`,
  );
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: {
      repoRoot: root,
      build: createFirstRunStoreBuilder({ repoRoot: root, toolchainRoot: toolchain }),
    },
    refreshRunner: async () => report,
  });
  try {
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    const refresh = await settledRefresh(base, headers);
    expect(refresh.state).toBe("failed");
    expect(refresh.error).toContain("fresh store build failed");
    expect(refresh.error.split("A previous first-run store was discarded as unhealthy")).toHaveLength(2);
  } finally {
    await app.close();
  }
});

it("an existing selection short-circuits first run and a refresh writes nothing", async () => {
  const { root, report } = await workspace();
  const store = join(root, "existing-store");
  await mkdir(store);
  const checkpoint = join(store, "initialization.json");
  await writeFile(checkpoint, JSON.stringify({ format: "mtg-tool-catalog-store-v1", controlFormat: checkpointFormat }));
  const backupDirectory = join(root, "existing-backups");
  const mediaDirectory = join(root, "existing-media");
  await mkdir(backupDirectory);
  await mkdir(mediaDirectory);
  const selectionModule = (await import(
    new URL("../../../scripts/application-selection.mjs", import.meta.url).href
  )) as {
    writeApplicationSelection(repoRoot: string, selection: unknown): Promise<unknown>;
  };
  await selectionModule.writeApplicationSelection(root, {
    format: "mtg-tool-application-selection-v1",
    checkpoint: {
      path: checkpoint,
      sha256: createHash("sha256")
        .update(await readFile(checkpoint))
        .digest("hex"),
    },
    backupDirectory,
    mediaDirectory,
  });
  const selectionPath = join(root, ".local", "application-selection.json");
  const selectionBytes = await readFile(selectionPath);
  const build = vi.fn(async () => {
    throw new Error("the first-run hook must not run with an existing selection");
  });
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build },
    refreshRunner: async () => report,
  });
  try {
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    expect((await settledRefresh(base, headers)).state).toBe("succeeded");
    expect(build).not.toHaveBeenCalled();
    const names = await readdir(join(root, ".local"));
    expect(names.filter((name) => name.startsWith("first-run-"))).toEqual([]);
    expect(names.filter((name) => name.startsWith(".first-run-build-"))).toEqual([]);
    expect(await readFile(selectionPath)).toEqual(selectionBytes);
  } finally {
    await app.close();
  }
});

it("sends one owned first-run-complete message after the selection is published", async () => {
  const { root, report } = await workspace();
  const send = vi.fn();
  const previousSend = process.send;
  const previousConnected = process.connected;
  const previousOwner = process.env.MTG_RUNTIME_OWNER;
  const owner = "11111111-1111-4111-8111-111111111111";
  process.send = send as typeof process.send;
  process.connected = true;
  process.env.MTG_RUNTIME_OWNER = owner;
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build: fakeStore },
    refreshRunner: async () => report,
  });
  try {
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    expect((await settledRefresh(base, headers)).state).toBe("succeeded");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      format: "archive-owned-runtime-v1",
      owner,
      status: "first-run-complete",
    });
  } finally {
    await app.close();
    process.send = previousSend;
    process.connected = previousConnected;
    if (previousOwner === undefined) delete process.env.MTG_RUNTIME_OWNER;
    else process.env.MTG_RUNTIME_OWNER = previousOwner;
  }
});

it("does not send first-run-complete without an owning parent channel", () => {
  const send = vi.fn();
  sendFirstRunComplete({ connected: true, send }, "11111111-1111-4111-8111-111111111111");
  sendFirstRunComplete({ connected: false, send }, "11111111-1111-4111-8111-111111111111");
  sendFirstRunComplete({ connected: true, send }, undefined);
  expect(send).toHaveBeenCalledTimes(1);
});

it("runs the transpiled builder with the running node when the toolchain has no tsx", async () => {
  const { root, report } = await workspace();
  const toolchain = join(root, "packaged-bundle");
  await mkdir(join(toolchain, "packages", "data", "scripts"), { recursive: true });
  await writeFile(
    join(toolchain, "packages", "data", "scripts", "catalog-production-application.js"),
    `import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== "first-run") process.exit(0);
writeFileSync(args.at(-1), JSON.stringify({ error: "compiled builder ran" }));
`,
  );
  const { app, base, headers, writes } = await start({
    catalogDatabasePath: join(root, ".local", "catalog", "catalog.sqlite"),
    firstRun: { repoRoot: root, build: createFirstRunStoreBuilder({ repoRoot: root, toolchainRoot: toolchain }) },
    refreshRunner: async () => report,
  });
  try {
    expect((await fetch(`${base}/api/catalog/refresh`, { method: "POST", headers: writes, body: "{}" })).status).toBe(
      202,
    );
    expect((await settledRefresh(base, headers)).error).toContain("compiled builder ran");
  } finally {
    await app.close();
  }
});
