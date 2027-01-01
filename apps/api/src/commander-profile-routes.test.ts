// The manual Commander profile preview/apply flow is retired (#668): a valid
// write-token call to either route must 404 and leave the store untouched.
// The parent Vitest entry spawns one child Node process with SQLITE_USE_URI=1,
// creates one authored fixture under .local, and removes only that fixture.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CatalogReadLease, CatalogReadStore, CatalogUserWritePlan, CatalogWriteStore } from "@mtg-tool/data";
import { commanderProfileSetupStatusSchema } from "@mtg-tool/shared";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { ProductionStores } from "../../../packages/data/scripts/named-collection-api-fixture.js";

const childFlag = "--authored-commander-profile-retired-routes-child";

const expected = {
  preview404: true,
  apply404: true,
  noWrites: true,
  nothingInstalled: true,
};

async function runChild() {
  const fixtureModule = await import("../../../packages/data/scripts/commander-profile-setup-fixture.js");
  const namedModule = await import("../../../packages/data/scripts/named-collection-api-fixture.js");
  const appModule = await import("../../../packages/data/scripts/catalog-production-application.js");
  const { buildApp } = await import("./app.js");

  const parentDir = fileURLToPath(new URL("../../../.local/commander-profile-api/", import.meta.url));
  await mkdir(parentDir, { recursive: true });
  const root = await mkdtemp(join(parentDir, "fixture-"));
  assert.equal(resolve(dirname(root)), resolve(parentDir), "Child root must be a direct child of its parent");

  const results: Partial<typeof expected> = {};
  const apps = new Set<FastifyInstance>();
  const stores = new Set<ProductionStores>();
  let currentStores: ProductionStores | undefined;
  let succeeded = false;
  let writes = 0;

  try {
    const fixture = await fixtureModule.createCommanderProfileSetupFixture(root);

    const reader: CatalogReadStore = {
      async acquire() {
        return currentStores!.reader.acquire();
      },
    };
    const writer: CatalogWriteStore = {
      async apply<T>(lease: CatalogReadLease, plan: CatalogUserWritePlan<T>): Promise<T> {
        writes += 1;
        return currentStores!.writer.apply(lease, plan);
      },
    };

    currentStores = await appModule.openProductionApplicationStores(fixture.handle);
    stores.add(currentStores);

    const app = await buildApp({
      catalogReadStore: reader,
      catalogWriteStore: writer,
      serveWeb: false as const,
      imageCacheDirectory: false as const,
      catalogDatabasePath: false as const,
      commanderRulesProfileArtifact: fixture.artifact,
      now: () => new Date("2026-10-10T12:00:00.000Z"),
    });
    apps.add(app);
    const health = await app.inject({ url: "/api/health" });
    assert.equal(health.statusCode, 200);
    const headers = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4310",
      "content-type": "application/json",
      "x-mtg-tool-write-token": health.json().writeToken as string,
    };

    async function snapshot() {
      const lease = await currentStores!.reader.acquire();
      try {
        return namedModule.namedCollectionFixtureSnapshotOf(lease.connection);
      } finally {
        lease.release();
      }
    }
    async function req(options: InjectOptions, status: number) {
      const response = await app.inject(options);
      assert.equal(response.statusCode, status, `${options.method ?? "GET"} ${String(options.url)}: ${response.body}`);
      assert.equal(response.headers["cache-control"], "no-store");
      return response;
    }

    // Build the removed URLs from a variable so the retired path is not
    // reintroduced as a literal anywhere the dead-code grep would find it.
    const profileUrl = "/api/commander-profile";
    const before = await snapshot();
    await req({ method: "POST", url: `${profileUrl}/preview`, headers, payload: {} }, 404);
    results.preview404 = true;
    await req({ method: "POST", url: `${profileUrl}/apply`, headers, payload: {} }, 404);
    results.apply404 = true;

    assert.equal(writes, 0);
    results.noWrites = true;
    assert.deepEqual(await snapshot(), before);
    const status = commanderProfileSetupStatusSchema.parse(
      (await req({ url: "/api/commander-profile/status" }, 200)).json(),
    );
    assert.equal(status.active, null);
    results.nothingInstalled = true;

    assert.deepEqual(results, expected, "Coverage flags must follow their actual assertions");
    await writeFile(`${root}.receipt.json`, JSON.stringify({ writes, flags: Object.keys(results) }, null, 2), {
      flag: "wx",
    });
    succeeded = true;
    process.stdout.write(`${JSON.stringify(results)}\n`);
  } finally {
    for (const app of apps) await app.close();
    for (const store of stores) store.close();
    if (succeeded) {
      assert.equal(resolve(dirname(root)), resolve(parentDir), "Cleanup parent mismatch");
      await fixtureModule.removeCommanderProfileSetupFixture(root);
    } else {
      try {
        await writeFile(
          join(root, "failure-receipt.json"),
          JSON.stringify({ message: "retired Commander profile route failure", writes, flags: results }, null, 2),
          { flag: "wx" },
        );
      } catch {
        // Best-effort; no source paths or raw errors are printed through the API.
      }
    }
  }
}

if (process.argv.includes(childFlag)) {
  await runChild().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
} else {
  const { expect, it } = await import("vitest");
  it("retired Commander profile preview and apply routes answer 404 and install nothing", () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
      env: { ...process.env, SQLITE_USE_URI: "1" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 178000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual(expected);
  }, 180000);
}
