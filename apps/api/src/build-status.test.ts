import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import {
  checkoutRootFromModule,
  decideBuildState,
  entryBuildStatus,
  parseBuildReceipt,
  readLatestBuild,
} from "./build-status.js";

const revisionA = "a".repeat(64);
const revisionB = "b".repeat(64);
const directories: string[] = [];
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function repository(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mtg-build-status-"));
  directories.push(path);
  return path;
}

async function writeReceipt(repoRoot: string, revision: string): Promise<void> {
  await mkdir(join(repoRoot, "apps", "api", "dist"), { recursive: true });
  await writeFile(
    join(repoRoot, "apps", "api", "dist", "build-receipt.json"),
    JSON.stringify({ format: "infinite-archive-build-receipt-v1", revision, builtAt: "2026-11-29T12:00:00.000Z" }),
  );
}

describe("build state decision", () => {
  it("stays quiet without a captured running build", () => {
    expect(decideBuildState({ sourceRevision: revisionB, runningRevision: null, latestBuildRevision: revisionA })).toBe(
      "current",
    );
  });

  it("is current when the checked-out product matches the running build", () => {
    expect(
      decideBuildState({ sourceRevision: revisionA, runningRevision: revisionA, latestBuildRevision: revisionA }),
    ).toBe("current");
  });

  it("does not call a matching source current when the on-disk build is another revision", () => {
    expect(
      decideBuildState({ sourceRevision: revisionA, runningRevision: revisionA, latestBuildRevision: revisionB }),
    ).toBe("build-and-restart-pending");
  });

  it("asks for a build and restart when source changed and no build matches it", () => {
    expect(
      decideBuildState({ sourceRevision: revisionB, runningRevision: revisionA, latestBuildRevision: revisionA }),
    ).toBe("build-and-restart-pending");
  });

  it("asks only for a restart once a successful build matches the source", () => {
    expect(
      decideBuildState({ sourceRevision: revisionB, runningRevision: revisionA, latestBuildRevision: revisionB }),
    ).toBe("restart-pending");
  });

  it("uses a differing build receipt as newer-build evidence without Git", () => {
    expect(decideBuildState({ sourceRevision: null, runningRevision: revisionA, latestBuildRevision: revisionB })).toBe(
      "restart-pending",
    );
    expect(decideBuildState({ sourceRevision: null, runningRevision: revisionA, latestBuildRevision: revisionA })).toBe(
      "current",
    );
  });
});

describe("build receipt", () => {
  it("rejects malformed or unknown receipt formats", async () => {
    expect(parseBuildReceipt(null)).toBeNull();
    expect(parseBuildReceipt({ format: "infinite-archive-build-receipt-v1", revision: "not-a-hash" })).toBeNull();
    expect(parseBuildReceipt({ format: "other", revision: revisionA })).toBeNull();
    const repoRoot = await repository();
    await mkdir(join(repoRoot, "apps", "api", "dist"), { recursive: true });
    await writeFile(join(repoRoot, "apps", "api", "dist", "build-receipt.json"), "{not json");
    await expect(readLatestBuild(repoRoot)).resolves.toBeNull();
  });

  it("treats an in-progress marker as unknown even beside a valid receipt", async () => {
    const repoRoot = await repository();
    await writeReceipt(repoRoot, revisionB);
    await writeFile(
      join(repoRoot, "apps", "api", "dist", "build-in-progress.json"),
      JSON.stringify({ format: "infinite-archive-build-in-progress-v1", token: "fixture-token" }),
    );
    await expect(readLatestBuild(repoRoot)).resolves.toBeNull();
  });
});

describe("entrypoint seam", () => {
  it("maps tsx source and compiled module paths to the same authored checkout root", () => {
    const repoRoot = resolve(tmpdir(), "mtg-build-entry-fixture");
    expect(
      checkoutRootFromModule(
        pathToFileURL(join(repoRoot, "apps", "api", "scripts", "catalog-production-server.ts")).href,
      ),
    ).toBe(repoRoot);
    expect(checkoutRootFromModule(pathToFileURL(join(repoRoot, "apps", "api", "dist", "index.js")).href)).toBe(
      repoRoot,
    );
  });

  it("captures the completed build only for an enabled entrypoint", async () => {
    const repoRoot = await repository();
    await writeReceipt(repoRoot, revisionB);
    await expect(entryBuildStatus({ repoRoot, enabled: false })).resolves.toBeUndefined();
    await expect(entryBuildStatus({ repoRoot, enabled: true })).resolves.toEqual({
      repoRoot,
      runningBuild: { revision: revisionB },
    });

    const empty = await repository();
    await expect(entryBuildStatus({ repoRoot: empty, enabled: true })).resolves.toEqual({
      repoRoot: empty,
      runningBuild: null,
    });
  });
});

describe("build status route", () => {
  it("reports one safe state, keeps no-store, and never opens the catalog", async () => {
    const repoRoot = await repository();
    await writeReceipt(repoRoot, revisionA);
    // The selected production entry captures this revision at startup, then a
    // newer completed build appears while the app is running.
    const buildStatus = await entryBuildStatus({ repoRoot, enabled: true });
    await writeReceipt(repoRoot, revisionB);
    let acquired = 0;
    app = await buildApp({
      serveWeb: false,
      imageCacheDirectory: false,
      backupDirectory: repoRoot,
      buildStatus,
      catalogReadStore: {
        acquire: async () => {
          acquired += 1;
          throw new Error("The build status read must not open the catalog");
        },
      } as never,
      catalogMaintenanceStore: { status: async () => ({ active: null, availability: "ready" }) } as never,
    });
    const headers = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" };

    const status = await app.inject({ url: "/api/build-status", headers });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ state: "restart-pending" });
    expect(status.headers["cache-control"]).toBe("no-store");
    expect(acquired).toBe(0);

    expect((await app.inject({ url: "/api/build-status?extra=1", headers })).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/build-status", headers: { host: "example.com" } })).statusCode).toBe(403);
  });

  it("is quiet without a captured build identity", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false, imageCacheDirectory: false });
    const response = await app.inject({
      url: "/api/build-status",
      headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ state: "current" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });
});
