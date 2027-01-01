// Real split-store production reader/writer, authored data only, native URI child.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const childFlag = "--authored-comparison-responsiveness-child";
const COMPARISON_LOTS = 100;
const HEALTH_BUDGET_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runChild() {
  const { createNamedCollectionFixture } = await import(
    "../../../packages/data/scripts/named-collection-api-fixture.js"
  );
  const { buildApp } = await import("./app.js");
  const { ComparisonRunnerError } = await import("./comparison-runner.js");
  const { COMPARISON_MAX_RESULT_BYTES } = await import("./comparison-worker.js");
  const { DeckImportPreviewCache } = await import("./deck-preview-cache.js");
  const { registerDecksRoutes } = await import("./routes/decks.js");
  const { deckBuildabilityResultSchema } = await import("@mtg-tool/shared");
  const Fastify = (await import("fastify")).default;

  const fixture = await createNamedCollectionFixture({ comparisonPrintings: COMPARISON_LOTS });
  const app = await buildApp({
    catalogReadStore: fixture.counted.reader,
    catalogWriteStore: fixture.counted.writer,
    catalogDatabasePath: false,
    serveWeb: false,
    imageCacheDirectory: false,
  });
  let success = false;
  try {
    const health = (await app.inject({ url: "/api/health" })).json();
    const writeHeaders = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4311",
      "x-mtg-tool-write-token": health.writeToken,
    };
    const readHeaders = { host: "127.0.0.1:4310" };

    const importNamedCsv = async (collectionId: string, csv: string) => {
      const preview = await app.inject({
        method: "POST",
        url: "/api/collection/named/import/preview",
        headers: writeHeaders,
        payload: { csv, destination: { kind: "existing", collectionId } },
      });
      assert.equal(preview.statusCode, 200, preview.body);
      const reviewed = preview.json();
      const apply = await app.inject({
        method: "POST",
        url: "/api/collection/named/import/apply",
        headers: writeHeaders,
        payload: {
          csv,
          destination: reviewed.destination,
          contentSha256: reviewed.preview.contentSha256,
          sourceContentSha256: reviewed.preview.sourceContentSha256,
          destinationReviewFingerprint: reviewed.destinationReviewFingerprint,
          expectedActiveSnapshotId: reviewed.expectedActiveSnapshotId,
          expectedCatalogReview: reviewed.expectedCatalogReview,
        },
      });
      assert.equal(apply.statusCode, 200, apply.body);
    };

    // Every authored printing identity is distinct, so the import creates one
    // inventory lot per requirement and the comparison has real work to cancel.
    const printings = await fixture.withLease(
      (lease) =>
        lease.connection.sqlite
          .prepare(
            "SELECT printing_id FROM printings WHERE collector_number LIKE 'ia83-%' ORDER BY collector_number LIMIT ?",
          )
          .pluck()
          .all(COMPARISON_LOTS) as string[],
    );
    assert.equal(printings.length, COMPARISON_LOTS, "Authored comparison printings are missing");
    const comparisonCsv = `scryfall_id,quantity,finish\n${printings.map((id) => `${id},1,${fixture.finish}`).join("\n")}\n`;
    await importNamedCsv(fixture.ids.idA, comparisonCsv);

    const collection = (
      await app.inject({
        url: `/api/collection/named/collections/${fixture.ids.idA}?limit=1`,
        headers: readHeaders,
      })
    ).json();
    assert.equal(collection.totalQuantity, COMPARISON_LOTS, collection);
    const oracleId = collection.items[0].oracleId as string;

    const directory = (await app.inject({ url: "/api/decks", headers: readHeaders })).json();
    const created = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers: writeHeaders,
      payload: { title: "Authored responsiveness", expectedCatalogReview: directory.catalogReview },
    });
    assert.equal(created.statusCode, 201, created.body);
    const saved = created.json();
    const document = {
      ...saved.document,
      version: {
        ...saved.document.version,
        entries: Array.from({ length: COMPARISON_LOTS }, () => ({
          entryId: randomUUID(),
          name: "Authored requirement",
          board: "mainboard",
          quantity: 1,
          identity: { state: "known", oracleId },
          printing: { state: "unlocked" },
        })),
      },
    };
    const appended = await app.inject({
      method: "POST",
      url: `/api/decks/${document.deckId}/versions`,
      headers: writeHeaders,
      payload: {
        document,
        expectedActiveVersionId: document.version.versionId,
        expectedCatalogReview: saved.catalogReview,
      },
    });
    assert.equal(appended.statusCode, 200, appended.body);
    const current = appended.json().document;
    const path = `/api/decks/${current.deckId}/versions/${current.version.versionId}/buildability`;
    const options = {
      collectionIds: [fixture.ids.idA],
      boards: ["mainboard"],
      includeBasicLands: true,
      useSpecifiedVersions: false,
      lookInOtherDecks: false,
      allowProxies: true,
      languages: null,
    };
    const pathWithOptions = `${path}?options=${encodeURIComponent(JSON.stringify(options))}`;

    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert(address && typeof address === "object", "Server did not report a loopback port");
    const base = `http://127.0.0.1:${address.port}`;
    const url = `${base}${pathWithOptions}`;

    const before = await fixture.takeSnapshot();
    const rowsBefore = await fixture.originalRows();
    const appliesBefore = fixture.counted.counters.applies;

    // (c) Non-cancelled baseline result.
    const baselineStarted = performance.now();
    const baselineResponse = await fetch(url);
    const baselineText = await baselineResponse.text();
    const baselineMs = performance.now() - baselineStarted;
    assert.equal(baselineResponse.status, 200, baselineText);
    const baselineBytes = Buffer.byteLength(baselineText, "utf8");
    assert(
      baselineBytes > 1024 * 1024,
      `The authored baseline (${baselineBytes} bytes) no longer covers the former 1 MiB regression`,
    );
    assert(
      baselineBytes <= COMPARISON_MAX_RESULT_BYTES,
      `The baseline exceeds the ${COMPARISON_MAX_RESULT_BYTES}-byte bound`,
    );
    const baseline = deckBuildabilityResultSchema.parse(JSON.parse(baselineText));
    assert.equal(baseline.state, "compared");
    if (baseline.state !== "compared") throw new Error("Expected a compared baseline result");
    assert.equal(baseline.matchedQuantity, COMPARISON_LOTS);
    assert.equal(baseline.missingQuantity, 0);

    // Idle health latency on the now-warm server, sampled the same way as during the comparison.
    const healthBaselineMs = median(
      await Promise.all(
        [0, 1, 2].map(async () => {
          const started = performance.now();
          const response = await fetch(`${base}/api/health`);
          await response.text();
          assert.equal(response.status, 200);
          return performance.now() - started;
        }),
      ),
    );

    // (a) Health stays responsive while the real worker is computing, and the
    // one-at-a-time guard refuses a second comparison, then a working cancel frees
    // the runner. A loaded PC can delay these probes past the comparison's own
    // finish, so retry the scenario rather than trust one probe ordering: only a
    // comparison still running when probed can exercise the busy guard and cancel.
    let healthMs = Number.NaN;
    let retried: unknown;
    let retries = 0;
    let retryMs = Number.NaN;
    let caught = false;
    for (let attempt = 0; attempt < 5 && !caught; attempt++) {
      const acquisitionsBeforeRequest = fixture.counted.counters.acquisitions;
      const controller = new AbortController();
      let comparisonSettled = false;
      const cancelled = fetch(url, { signal: controller.signal }).then(
        (response) => {
          comparisonSettled = true;
          return response;
        },
        (error: unknown) => {
          comparisonSettled = true;
          throw error;
        },
      );
      void cancelled.catch(() => undefined);
      for (let poll = 0; poll < 600 && !comparisonSettled; poll++) {
        if (fixture.counted.counters.acquisitions > acquisitionsBeforeRequest) break;
        await sleep(5);
      }
      assert(
        fixture.counted.counters.acquisitions > acquisitionsBeforeRequest,
        "The comparison request never reached the server",
      );
      if (comparisonSettled) {
        controller.abort();
        await cancelled.catch(() => undefined);
        continue;
      }

      // Sample only while the comparison is outstanding. The probes run together so
      // the whole batch costs one round trip; three health samples filter a single
      // scheduling spike, while a blocked event loop delays every one of them.
      const healthProbes = [0, 1, 2].map(async () => {
        const started = performance.now();
        const response = await fetch(`${base}/api/health`);
        const health = performance.now() - started;
        const body = await response.text();
        assert.equal(response.status, 200, body);
        assert.equal(response.headers.get("cache-control"), "no-store");
        return health;
      });
      const busyProbe = fetch(url).then(async (response) => ({ response, body: await response.text() }));
      const [sampleMs, busy] = await Promise.all([Promise.all(healthProbes), busyProbe]);
      if (busy.response.status === 409 && !comparisonSettled) {
        caught = true;
      } else {
        // A 200 is only valid when the first comparison already finished (the busy
        // probe then ran a fresh, correct comparison), never while it is still live.
        if (busy.response.status !== 409) {
          assert(
            comparisonSettled,
            `A second comparison ran while the first was still outstanding: ${busy.body.slice(0, 200)}`,
          );
          assert.deepEqual(deckBuildabilityResultSchema.parse(JSON.parse(busy.body)), baseline);
        }
        controller.abort();
        await cancelled.catch(() => undefined);
        continue;
      }

      healthMs = median(sampleMs);

      controller.abort();
      await cancelled.catch(() => undefined);

      // (b) The runner drains after the abort and a new comparison succeeds.
      const retryStarted = performance.now();
      for (retries = 0; retries < 100; retries++) {
        const response = await fetch(url);
        const body = await response.text();
        if (response.status === 200) {
          retried = JSON.parse(body);
          break;
        }
        assert.equal(response.status, 409, body);
        await sleep(25);
      }
      retryMs = performance.now() - retryStarted;
    }

    assert(
      caught,
      "The authored comparison finished before the API could be probed 5 times; raise COMPARISON_LOTS to keep a probe window",
    );
    // A fixed user-visible stall budget: a multiple of the idle baseline failed whenever other
    // work loaded the PC (#1050), while a comparison blocking the loop stalls health for seconds.
    assert(
      healthMs < HEALTH_BUDGET_MS,
      `Health took ${healthMs.toFixed(1)}ms during comparison (idle baseline ${healthBaselineMs.toFixed(1)}ms; budget ${HEALTH_BUDGET_MS}ms)`,
    );
    assert(retried !== undefined, "The comparison runner stayed busy after the abort");
    // A working cancel frees the runner almost at once. If the abort were ignored the
    // first comparison would run to its natural end and every retry until then is 409.
    assert(
      retries <= 3,
      `The runner reported busy for ${retries} retries after the abort; the comparison was not cancelled`,
    );
    const retriedResult = deckBuildabilityResultSchema.parse(retried);
    assert.deepEqual(retriedResult, baseline);
    // Recovery is bounded by `retries`; this only guards a hung runner, and a
    // loaded PC stretches worker teardown and restart well past the old 5s.
    assert(retryMs < 30_000, `The runner did not recover within 30s (${retryMs.toFixed(1)}ms)`);

    // (d) Comparison traffic is read-only.
    assert.deepEqual(await fixture.takeSnapshot(), before);
    assert.deepEqual(await fixture.originalRows(), rowsBefore);
    assert.equal(fixture.counted.counters.applies, appliesBefore);
    assert.equal(fixture.counted.counters.acquisitions, fixture.counted.counters.releases);

    // Abnormal worker exits surface as 503 from the comparison route.
    await fixture.withLease(async (lease) => {
      const routeApp = Fastify({ logger: false });
      const runner = {
        busy: false,
        run: async (): Promise<never> => {
          throw new ComparisonRunnerError("comparison-worker-failed", "Authored abnormal exit");
        },
        close: async () => undefined,
      };
      registerDecksRoutes(routeApp, {
        catalog: lease.connection,
        comparisonRunner: runner,
        now: () => new Date(),
        previewCache: new DeckImportPreviewCache(),
      });
      try {
        const failed = await routeApp.inject({ url: pathWithOptions, headers: readHeaders });
        assert.equal(failed.statusCode, 503, failed.body);
        runner.busy = true;
        const conflicted = await routeApp.inject({ url: pathWithOptions, headers: readHeaders });
        assert.equal(conflicted.statusCode, 409, conflicted.body);
      } finally {
        await routeApp.close();
      }
    });

    success = true;
    process.stdout.write(
      JSON.stringify({
        passed: true,
        baselineMs: Number(baselineMs.toFixed(1)),
        baselineBytes,
        healthMs: Number(healthMs.toFixed(1)),
        retryMs: Number(retryMs.toFixed(1)),
        retries,
        comparisonLots: COMPARISON_LOTS,
        noWrites: true,
        noStore: true,
        abnormalExit503: true,
        busy409: true,
      }),
    );
  } catch (error) {
    await fixture.preserveFailureReceipt({
      stage: "comparison-responsiveness",
      error: error instanceof Error ? error.stack : String(error),
    });
    throw error;
  } finally {
    await app.close();
    if (success) await fixture.dispose();
  }
}

if (process.argv.includes(childFlag)) await runChild();
else {
  const { it, expect } = await import("vitest");
  it("keeps the API responsive and recoverable while a comparison is cancelled", () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
      env: { ...process.env, SQLITE_USE_URI: "1" },
      windowsHide: true,
      encoding: "utf8",
      // Hang guard only: the real split-store child is starved while concurrent
      // gates share the PC, so leave a 3x margin over its isolated time.
      timeout: 540_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toMatchObject({
      passed: true,
      noWrites: true,
      noStore: true,
      abnormalExit503: true,
      busy409: true,
    });
  }, 600_000);
}

function median(samples: number[]): number {
  return [...samples].sort((left, right) => left - right)[Math.floor(samples.length / 2)] ?? Number.NaN;
}
