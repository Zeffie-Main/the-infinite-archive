// Authored production fixture: proves the warm-up pre-pays the same checks as a
// request. The child owns the native fixture so SQLITE_USE_URI=1 is set before
// the SQLite binding loads; the parent only asserts the bounded JSON receipt.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { createCatalogWarmUp } from "./catalog-warm-up.js";

const childFlag = "--authored-catalog-warm-up-child";

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function runChild() {
  const data = await import("../../../packages/data/scripts/named-collection-api-fixture.js");
  const application = await import("../../../packages/data/scripts/catalog-production-application.js");
  const composition = await import("../../../packages/data/src/catalog-production-composition-read-store.js");
  const { buildApp: build } = await import("./app.js");
  let fixture: Awaited<ReturnType<typeof data.createNamedCollectionFixture>> | undefined;
  let app: Awaited<ReturnType<typeof build>> | undefined;
  let reader: Awaited<ReturnType<typeof composition.openProductionCompositionReadStore>> | undefined;
  let writer: ReturnType<typeof composition.openProductionCompositionWriteStore> | undefined;
  try {
    fixture = await data.createNamedCollectionFixture();
    const handle = await application.readProductionApplicationHandle(
      fixture.paths.namedCheckpoint,
      fixture.pins.namedCheckpoint,
    );
    const stages: string[] = [];
    reader = await composition.openProductionCompositionReadStore({
      ...handle,
      onPerformanceStage: (stage) => stages.push(stage),
    });
    writer = composition.openProductionCompositionWriteStore(handle);
    let warmCalls = 0;
    let warmDone: Promise<void> = Promise.resolve();
    const warmReader = {
      acquire: () => reader!.acquire(),
      warm: () => {
        warmCalls += 1;
        warmDone = reader!.warm!();
        return warmDone;
      },
    };
    const captures = () => stages.filter((stage) => stage === "reference-capture").length;

    // A changed head after the store opened is exactly the restart/save state the
    // warm-up must pre-pay before the first request arrives.
    stages.length = 0;
    await data.advanceProductionComposition(handle, 1);
    app = await build({
      catalogReadStore: warmReader,
      catalogWriteStore: writer,
      catalogDatabasePath: false,
      serveWeb: false,
      imageCacheDirectory: false,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    await waitFor(() => warmCalls === 1, "warm-up did not run after start");
    await warmDone;
    assert.equal(warmCalls, 1, "warm-up must run once after start");
    assert(captures() >= 1, "warm-up must run the full reference check");
    const capturesAfterWarm = captures();

    // The first request after the warm-up must reuse the pre-paid check.
    const warmRequest = await app.inject({ url: "/api/cards/search?q=Fixture" });
    assert.equal(warmRequest.statusCode, 200, warmRequest.body);
    assert.equal(captures(), capturesAfterWarm, "a request after warm-up must not redo the full check");

    // A real save must queue exactly one more warm-up, and the next request
    // must again reuse the check that warm-up paid for.
    const health = (await app.inject({ url: "/api/health" })).json();
    const headers = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4311",
      "x-mtg-tool-write-token": health.writeToken as string,
    };
    const preview = await app.inject({
      method: "POST",
      url: "/api/collection/named/import/preview",
      headers,
      payload: { csv: fixture.csvA, destination: { kind: "new", name: "Warm-up save" } },
    });
    assert.equal(preview.statusCode, 200, preview.body);
    const reviewed = preview.json();
    const applied = await app.inject({
      method: "POST",
      url: "/api/collection/named/import/apply",
      headers,
      payload: {
        csv: fixture.csvA,
        destination: reviewed.destination,
        contentSha256: reviewed.preview.contentSha256,
        sourceContentSha256: reviewed.preview.sourceContentSha256,
        destinationReviewFingerprint: reviewed.destinationReviewFingerprint,
        expectedActiveSnapshotId: reviewed.expectedActiveSnapshotId,
        expectedCatalogReview: reviewed.expectedCatalogReview,
        acknowledgeWarnings: true,
      },
    });
    assert.equal(applied.statusCode, 200, applied.body);
    await waitFor(() => warmCalls === 2, "warm-up did not run after a save");
    await warmDone;
    assert.equal(warmCalls, 2, "warm-up must run once after a save");
    const capturesAfterSave = captures();
    const saveRequest = await app.inject({ url: "/api/cards/search?q=Fixture" });
    assert.equal(saveRequest.statusCode, 200, saveRequest.body);
    assert.equal(captures(), capturesAfterSave, "a request after a save warm-up must not redo the full check");

    // A later change still forces the same full recheck: the warm-up only pre-pays it.
    const capturesBeforeChange = captures();
    await data.advanceProductionComposition(handle, 1);
    const changed = await app.inject({ url: "/api/cards/search?q=Fixture" });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal(captures(), capturesBeforeChange + 1, "a changed head must still redo the full check");
    process.stdout.write(
      JSON.stringify({
        passed: true,
        startedWarmUpOnce: true,
        savedWarmUpOnce: true,
        requestReusesWarmUp: true,
        changedHeadRechecks: true,
      }),
    );
  } finally {
    await app?.close();
    writer?.close();
    reader?.close();
    await fixture?.dispose();
  }
}

if (process.argv.includes(childFlag)) await runChild();
else {
  const { describe, expect, it, vi } = await import("vitest");

  describe("catalog warm-up", () => {
    it("coalesces overlapping warm-ups into one check and one follow-up", async () => {
      let release!: () => void;
      const gate = new Promise<void>((done) => {
        release = done;
      });
      let calls = 0;
      const warmUp = createCatalogWarmUp({
        async warm() {
          calls += 1;
          await gate;
        },
      });
      warmUp.afterStart();
      warmUp.afterSave();
      warmUp.afterSave();
      expect(calls).toBe(1);
      release();
      await warmUp.idle();
      expect(calls).toBe(2);
    });

    it("reports a failed warm-up without rejecting", async () => {
      const errors: unknown[] = [];
      const warmUp = createCatalogWarmUp(
        {
          async warm() {
            throw new Error("warm-up boom");
          },
        },
        (error) => errors.push(error),
      );
      warmUp.afterStart();
      await warmUp.idle();
      expect(errors).toHaveLength(1);
    });

    it("keeps idle() resolved when the reporter itself throws", async () => {
      const warmUp = createCatalogWarmUp(
        {
          async warm() {
            throw new Error("check failed");
          },
        },
        () => {
          throw new Error("reporter failed");
        },
      );
      warmUp.afterStart();
      await expect(warmUp.idle()).resolves.toBeUndefined();
    });

    it("does not warm when no split reader is configured", async () => {
      const warmUp = createCatalogWarmUp(undefined);
      warmUp.afterStart();
      warmUp.afterSave();
      await warmUp.idle();
      expect(warmUp.enabled).toBe(false);
    });

    it("runs one warm-up after the app starts listening", async () => {
      let calls = 0;
      const app = await buildApp({
        serveWeb: false,
        imageCacheDirectory: false,
        catalogReadStore: {
          async acquire() {
            throw new Error("not used by this test");
          },
          async warm() {
            calls += 1;
          },
        },
      });
      await app.listen({ host: "127.0.0.1", port: 0 });
      await vi.waitFor(() => expect(calls).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toBe(1);
      await app.close();
    });

    it("reports a failing warm-up and keeps the app listening", async () => {
      const report = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const app = await buildApp({
          serveWeb: false,
          imageCacheDirectory: false,
          catalogReadStore: {
            async acquire() {
              throw new Error("not used by this test");
            },
            async warm() {
              throw new Error("warm-up boom");
            },
          },
        });
        await app.listen({ host: "127.0.0.1", port: 0 });
        await vi.waitFor(() => expect(report).toHaveBeenCalled());
        expect(report.mock.calls.some((call) => String(call[0]).includes("warm-up"))).toBe(true);
        expect(app.server.listening).toBe(true);
        await app.close();
      } finally {
        report.mockRestore();
      }
    });
  });

  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "pre-pays the catalog check after start and after a save without weakening it",
    () => {
      const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        encoding: "utf8",
        timeout: 178_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      expect(child.status, child.stderr || child.stdout).toBe(0);
      expect(JSON.parse(child.stdout.trim())).toMatchObject({
        passed: true,
        startedWarmUpOnce: true,
        savedWarmUpOnce: true,
        requestReusesWarmUp: true,
        changedHeadRechecks: true,
      });
    },
    180_000,
  );
}
