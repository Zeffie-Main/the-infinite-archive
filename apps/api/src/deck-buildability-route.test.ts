// Real split-store production reader/writer, authored data only, native URI child.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const childFlag = "--authored-buildability-child";
async function runChild() {
  const { createNamedCollectionFixture } = await import(
    "../../../packages/data/scripts/named-collection-api-fixture.js"
  );
  const { buildApp } = await import("./app.js");
  const { deckBuildabilityResultSchema } = await import("@mtg-tool/shared");
  const fixture = await createNamedCollectionFixture();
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
    const headers = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4311",
      "x-mtg-tool-write-token": health.writeToken,
    };
    for (const [collectionId, csv] of [
      [fixture.ids.idA, fixture.csvA],
      [fixture.ids.idB, fixture.csvB],
    ]) {
      const preview = await app.inject({
        method: "POST",
        url: "/api/collection/named/import/preview",
        headers,
        payload: { csv, destination: { kind: "existing", collectionId } },
      });
      assert.equal(preview.statusCode, 200, preview.body);
      const reviewed = preview.json();
      const apply = await app.inject({
        method: "POST",
        url: "/api/collection/named/import/apply",
        headers,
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
    }
    const directory = (await app.inject({ url: "/api/decks", headers })).json();
    const created = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: "Authored buildability", expectedCatalogReview: directory.catalogReview },
    });
    assert.equal(created.statusCode, 201, created.body);
    const saved = created.json();
    const a = (
      await app.inject({ url: `/api/collection/named/collections/${fixture.ids.idA}?limit=1`, headers })
    ).json();
    const doc = {
      ...saved.document,
      version: {
        ...saved.document.version,
        entries: [
          {
            entryId: randomUUID(),
            name: "Authored requirement",
            board: "mainboard",
            quantity: 7,
            identity: { state: "known", oracleId: a.items[0].oracleId },
            printing: {
              state: "printing",
              printingId: fixture.printingId,
              finish: { state: "exact", value: fixture.finish },
            },
          },
        ],
      },
    };
    const appended = await app.inject({
      method: "POST",
      url: `/api/decks/${doc.deckId}/versions`,
      headers,
      payload: {
        document: doc,
        expectedActiveVersionId: doc.version.versionId,
        expectedCatalogReview: saved.catalogReview,
      },
    });
    assert.equal(appended.statusCode, 200, appended.body);
    const current = appended.json().document;
    const before = await fixture.takeSnapshot(),
      pins = await fixture.componentHashes(),
      original = await fixture.originalRows();
    const base = `/api/decks/${current.deckId}/versions/${current.version.versionId}/buildability`;
    const options = {
      collectionIds: [fixture.ids.idA],
      boards: ["mainboard"],
      includeBasicLands: true,
      useSpecifiedVersions: true,
      lookInOtherDecks: false,
      allowProxies: true,
      languages: null,
    };
    const request = (choices = options) =>
      app.inject({ url: base + "?options=" + encodeURIComponent(JSON.stringify(choices)), headers });
    const first = await request();
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.headers["cache-control"], "no-store");
    // Collection mode's pair path must run through one comparison worker and return the same results.
    const pair = await app.inject({
      url: base + "?options=" + encodeURIComponent(JSON.stringify(options)) + "&pair=1",
      headers,
    });
    assert.equal(pair.statusCode, 200, pair.body);
    const [pairExact, pairRelaxed] = pair.json();
    assert.deepEqual(pairExact, first.json());
    assert.deepEqual(pairRelaxed, (await request({ ...options, useSpecifiedVersions: false })).json());
    const result = deckBuildabilityResultSchema.parse(first.json());
    assert.equal(result.state, "compared");
    if (result.state !== "compared") throw new Error("Comparison missing");
    assert.equal(result.matchedQuantity, a.totalQuantity);
    assert.equal(result.missingQuantity, 7 - a.totalQuantity);
    assert(
      result.rows.every((row) =>
        row.candidates.every(
          (candidate) =>
            candidate.lot.collectionId === fixture.ids.idA && candidate.lot.snapshotId === a.activeSnapshotId,
        ),
      ),
    );
    assert(!JSON.stringify(result).includes(fixture.ids.nsA));
    const b = (
      await app.inject({ url: `/api/collection/named/collections/${fixture.ids.idB}?limit=1`, headers })
    ).json();
    const both = (await request({ ...options, collectionIds: [fixture.ids.idA, fixture.ids.idB] })).json();
    assert.equal(both.matchedQuantity, Math.min(7, a.totalQuantity + b.totalQuantity));
    // D102: imported holdings are assumed not to be proxies, so turning proxies off still matches
    // the same copies (the fixture marks none as a proxy; only an explicit mark would exclude one).
    const withoutProxies = (await request({ ...options, allowProxies: false })).json();
    assert.equal(withoutProxies.matchedQuantity, a.totalQuantity);
    assert.equal(withoutProxies.missingQuantity, 7 - a.totalQuantity);
    assert(
      withoutProxies.rows[0].candidates.every(
        (candidate: { lot: { proxy: unknown }; reasons: string[] }) =>
          JSON.stringify(candidate.lot.proxy) === JSON.stringify({ state: "known", value: false }) &&
          !candidate.reasons.includes("proxy-status-unknown"),
      ),
    );
    const empty = (await request({ ...options, collectionIds: [fixture.ids.manualId] })).json();
    assert.equal(empty.missingQuantity, 7);
    for (const query of [
      "",
      "?options=not-json",
      "?options=" + encodeURIComponent(JSON.stringify({ ...options, sourceNamespace: fixture.ids.nsA })),
      "?options=" + encodeURIComponent(JSON.stringify(options)) + "&source=other",
    ])
      assert.equal((await app.inject({ url: base + query, headers })).statusCode, 400);
    assert.equal((await request({ ...options, collectionIds: [randomUUID()] })).statusCode, 404);
    assert.equal(
      (
        await app.inject({
          url:
            base.replace(current.version.versionId, randomUUID()) +
            "?options=" +
            encodeURIComponent(JSON.stringify(options)),
          headers,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          url: base + "?options=" + encodeURIComponent(JSON.stringify(options)),
          headers: { host: "outside.example" },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          url: base + "?options=" + encodeURIComponent(JSON.stringify(options)),
          headers: { ...headers, origin: "https://outside.example" },
        })
      ).statusCode,
      403,
    );
    const old = (
      await app.inject({
        url: `/api/decks/${current.deckId}/versions/${saved.document.version.versionId}/buildability?options=${encodeURIComponent(JSON.stringify(options))}`,
        headers,
      })
    ).json();
    assert.equal(old.requiredQuantity, 0);
    assert.deepEqual(await fixture.takeSnapshot(), before);
    assert.deepEqual(await fixture.componentHashes(), pins);
    assert.deepEqual(await fixture.originalRows(), original);
    assert.equal(fixture.counted.counters.acquisitions, fixture.counted.counters.releases);
    success = true;
    process.stdout.write(
      JSON.stringify({
        passed: true,
        productionReader: true,
        currentHeadsOnly: true,
        independentHoldings: true,
        proxyUnknown: true,
        oldVersionPinned: true,
        protectedReads: true,
        exactPreservation: true,
        balancedLeases: true,
      }),
    );
  } catch (error) {
    await fixture.preserveFailureReceipt({
      stage: "buildability",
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
  it("compares pinned deck requirements through the production split reader without writes", () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
      env: { ...process.env, SQLITE_USE_URI: "1" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 178000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toMatchObject({
      passed: true,
      exactPreservation: true,
      balancedLeases: true,
    });
  }, 180000);
}
