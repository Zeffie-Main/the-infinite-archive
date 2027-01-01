// Real split-store production reader/writer, authored data only, native URI child.
//
// IA-117: deck comparison must read each lot's stored import row Proxy flag so
// an explicit `false` satisfies `allowProxies: false`, an explicit `true` is a
// disallowed proxy, and a missing/blank flag (or no import row at all) is assumed
// not a proxy (D102) while an unreadable value stays explicitly unknown.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const childFlag = "--authored-proxy-status-child";

async function runChild() {
  const { createNamedCollectionFixture } = await import(
    "../../../packages/data/scripts/named-collection-api-fixture.js"
  );
  const { prepareManualHoldingUserWrite } = await import("@mtg-tool/data");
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

    // Generic CSV keeps an unknown `proxy` column as preserved source metadata;
    // the importer's authored write path is used unchanged (warnings acknowledged).
    const importBinder = async (csv: string, name: string) => {
      const preview = await app.inject({
        method: "POST",
        url: "/api/collection/named/import/preview",
        headers,
        payload: { csv, destination: { kind: "new", name } },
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
          acknowledgeWarnings: true,
        },
      });
      assert.equal(apply.statusCode, 200, apply.body);
      const report = apply.json();
      assert.equal(typeof report.collectionId, "string");
      return { collectionId: report.collectionId as string };
    };

    const printingId = fixture.printingId;
    const knownBinder = await importBinder(
      `scryfall_id,quantity,finish,proxy\n${printingId},2,foil,false\n${printingId},3,foil,true\n`,
      "Authored proxies known",
    );
    const unknownBinder = await importBinder(
      `scryfall_id,quantity,finish,proxy\n${printingId},2,foil,\n${printingId},2,foil,maybe\n`,
      "Authored proxies unknown",
    );
    const absentBinder = await importBinder(fixture.csvA, "Authored proxies absent");

    const knownItems = (
      await app.inject({
        url: `/api/collection/named/collections/${knownBinder.collectionId}?limit=1`,
        headers,
      })
    ).json();
    const oracleId = knownItems.items[0].oracleId as string;
    assert.equal(typeof oracleId, "string");

    // A manual lot has no import row (`import_batch_id`/`import_row_ordinal` null).
    // Add it through the production guarded manual-holding write path.
    {
      const lease = await fixture.counted.reader.acquire();
      try {
        const plan = prepareManualHoldingUserWrite(lease.connection, {
          sourceNamespace: fixture.ids.manualNamespace,
          expectedActiveSnapshotId: null,
          changedAt: "2026-10-23T00:00:00.000Z",
          change: {
            type: "add",
            holding: {
              oracleId,
              printingId,
              finish: "foil",
              condition: "near-mint",
              language: "en",
              quantity: 2,
            },
          },
        });
        await fixture.counted.writer.apply(lease, plan);
      } finally {
        lease.release();
      }
    }

    const directory = (await app.inject({ url: "/api/decks", headers })).json();
    const created = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: "Authored proxy status", expectedCatalogReview: directory.catalogReview },
    });
    assert.equal(created.statusCode, 201, created.body);
    const saved = created.json();
    const doc = {
      ...saved.document,
      version: {
        ...saved.document.version,
        entries: [
          {
            entryId: randomUUID(),
            name: "Authored proxy requirement",
            board: "mainboard",
            quantity: 5,
            identity: { state: "known", oracleId },
            printing: {
              state: "printing",
              printingId,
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

    const base = `/api/decks/${current.deckId}/versions/${current.version.versionId}/buildability`;
    const options = (collectionIds: string[], allowProxies: boolean) => ({
      allowProxies,
      useSpecifiedVersions: true,
      boards: ["mainboard"],
      includeBasicLands: true,
      lookInOtherDecks: false,
      languages: null,
      collectionIds,
    });
    const compare = async (collectionIds: string[], allowProxies: boolean) => {
      const response = await app.inject({
        url: `${base}?options=${encodeURIComponent(JSON.stringify(options(collectionIds, allowProxies)))}`,
        headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers["cache-control"], "no-store");
      const parsed = deckBuildabilityResultSchema.parse(response.json());
      assert.equal(parsed.state, "compared");
      if (parsed.state !== "compared") throw new Error("Comparison missing");
      assert.equal(parsed.rows.length, 1);
      return parsed;
    };

    const before = await fixture.takeSnapshot();
    const pins = await fixture.componentHashes();
    const original = await fixture.originalRows();

    // (1)+(2) Proxy false is known non-proxy; proxy true is a disallowed proxy
    // until proxies are allowed.
    const denied = await compare([knownBinder.collectionId], false);
    const deniedCandidates = denied.rows[0]!.candidates;
    assert.equal(deniedCandidates.length, 2);
    const plain = deniedCandidates.find(
      (candidate) => candidate.lot.proxy.state === "known" && candidate.lot.proxy.value === false,
    );
    if (!plain) throw new Error("Known non-proxy candidate missing");
    assert.deepEqual(plain.lot.proxy, { state: "known", value: false });
    assert.equal(plain.state, "eligible");
    assert.deepEqual(plain.reasons, []);
    assert(plain.matchedQuantity > 0, "Proxy false candidate did not match");
    assert(!plain.reasons.includes("proxy-status-unknown"));
    const proxied = deniedCandidates.find(
      (candidate) => candidate.lot.proxy.state === "known" && candidate.lot.proxy.value === true,
    );
    if (!proxied) throw new Error("Known proxy candidate missing");
    assert.deepEqual(proxied.lot.proxy, { state: "known", value: true });
    assert.equal(proxied.state, "excluded");
    assert.deepEqual(proxied.reasons, ["proxy-disallowed"]);
    assert.equal(proxied.matchedQuantity, 0);
    assert.equal(denied.rows[0]!.matchedQuantity, plain.matchedQuantity);
    assert(denied.matchedQuantity > 0);

    const permitted = await compare([knownBinder.collectionId], true);
    const permittedCandidates = permitted.rows[0]!.candidates;
    const permittedPlain = permittedCandidates.find(
      (candidate) => candidate.lot.proxy.state === "known" && candidate.lot.proxy.value === false,
    );
    const permittedProxied = permittedCandidates.find(
      (candidate) => candidate.lot.proxy.state === "known" && candidate.lot.proxy.value === true,
    );
    if (!permittedPlain || !permittedProxied) throw new Error("Permitted candidates missing");
    assert.equal(permittedPlain.state, "eligible");
    assert.equal(permittedProxied.state, "eligible");
    assert(permittedProxied.matchedQuantity > 0, "Allowed proxy candidate did not match");
    assert.equal(permitted.matchedQuantity, 5);
    assert.equal(permitted.rows[0]!.state, "matched");

    // (3) D102: a blank Proxy value is assumed not a proxy, but a present value that
    // cannot be read ("maybe") stays explicitly unknown and never satisfies the match.
    const mixedResult = await compare([unknownBinder.collectionId], false);
    const mixedCandidates = mixedResult.rows[0]!.candidates;
    assert.equal(mixedCandidates.length, 2);
    const assumed = mixedCandidates.filter((candidate) => candidate.lot.proxy.state === "known");
    const unreadable = mixedCandidates.filter((candidate) => candidate.lot.proxy.state === "unknown");
    assert.equal(assumed.length, 1, "The blank-value lot must be assumed not a proxy");
    assert.equal(unreadable.length, 1, "The unreadable-value lot must stay unknown");
    assert.deepEqual(assumed[0]!.lot.proxy, { state: "known", value: false });
    assert.equal(assumed[0]!.state, "eligible");
    assert(assumed[0]!.matchedQuantity > 0);
    assert.deepEqual(unreadable[0]!.lot.proxy, { state: "unknown", reason: "not-in-source" });
    assert.equal(unreadable[0]!.state, "unknown");
    assert(unreadable[0]!.reasons.includes("proxy-status-unknown"));
    assert(!unreadable[0]!.reasons.includes("proxy-disallowed"));
    assert.equal(unreadable[0]!.matchedQuantity, 0);

    // (3) A stored import row with no Proxy key at all is assumed not a proxy.
    const absent = await compare([absentBinder.collectionId], false);
    const absentCandidates = absent.rows[0]!.candidates;
    assert.equal(absentCandidates.length, 1);
    assert.deepEqual(absentCandidates[0]!.lot.proxy, { state: "known", value: false });
    assert.equal(absentCandidates[0]!.state, "eligible");
    assert(absentCandidates[0]!.reasons.every((reason) => reason !== "proxy-status-unknown"));
    assert(absentCandidates[0]!.matchedQuantity > 0, "An unmarked import must match with proxies off");
    assert(absent.matchedQuantity > 0);

    // (4) A manual lot with no import row is assumed not a proxy as well.
    const manualState = await fixture.sourceState(fixture.ids.manualNamespace);
    assert.equal(manualState.lots.length, 1);
    assert.equal(manualState.lots[0]!.import_batch_id, null);
    assert.equal(manualState.lots[0]!.import_row_ordinal, null);
    const manual = await compare([fixture.ids.manualId], false);
    const manualCandidates = manual.rows[0]!.candidates;
    assert.equal(manualCandidates.length, 1);
    assert.equal(manualCandidates[0]!.lot.lotId, manualState.lots[0]!.id);
    assert.deepEqual(manualCandidates[0]!.lot.proxy, { state: "known", value: false });
    assert.equal(manualCandidates[0]!.state, "eligible");
    assert(manualCandidates[0]!.matchedQuantity > 0);

    // (5) Comparison reads never change holdings, snapshots or component files.
    assert.deepEqual(await fixture.takeSnapshot(), before);
    assert.deepEqual(await fixture.componentHashes(), pins);
    assert.deepEqual(await fixture.originalRows(), original);
    assert.equal(fixture.counted.counters.acquisitions, fixture.counted.counters.releases);

    success = true;
    process.stdout.write(
      JSON.stringify({
        passed: true,
        proxyFalseEligibleAndMatched: true,
        proxyTrueExcluded: true,
        proxyTrueEligibleWhenAllowed: true,
        blankAndMalformedUnknown: true,
        absentKeyUnknown: true,
        manualLotUnknown: true,
        exactPreservation: true,
        balancedLeases: true,
      }),
    );
  } catch (error) {
    await fixture.preserveFailureReceipt({
      stage: "proxy-status",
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
  it("classifies lot proxy status from stored import rows during deck comparison", () => {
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
      proxyFalseEligibleAndMatched: true,
      proxyTrueExcluded: true,
      proxyTrueEligibleWhenAllowed: true,
      blankAndMalformedUnknown: true,
      absentKeyUnknown: true,
      manualLotUnknown: true,
      exactPreservation: true,
      balancedLeases: true,
    });
  }, 180000);
}
