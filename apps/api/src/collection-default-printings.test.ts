import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import process from "node:process";
import { expect, it } from "vitest";
import type { CatalogWriteStore, CollectionImportPreview } from "@mtg-tool/data";

process.env.SQLITE_USE_URI = "1";
const { createNamedCollectionFixture } = await import("../../../packages/data/scripts/named-collection-api-fixture.js");
const { resolveCatalogReference, selectCatalogRepresentativePrinting } = await import("@mtg-tool/data");
const { beginArtifact, finishArtifact, maintainArtifacts, projectRoot } = await import(
  "../../../scripts/artifacts.mjs"
);
const { buildApp } = await import("./app.js");
const { compactPreview } = await import("./routes/shared.js");

const name = "Fixture Dawn // Fixture Dusk";
const oracleId = "10000000-0000-4000-8000-000000000001";
const englishPrintingId = "20000000-0000-4000-8000-000000000002";
const japanesePrintingId = "20000000-0000-4000-8000-000000000001";
const collectionSource = "primary-collection";
const previewUrl = "/api/collection/import/preview";
const applyUrl = "/api/collection/import/apply";
const namedPreviewUrl = "/api/collection/named/import/preview";
const namedApplyUrl = "/api/collection/named/import/apply";

it("bounds selected printing rows without changing review-row meaning", () => {
  const selectedRows: CollectionImportPreview["rows"] = Array.from({ length: 501 }, (_, index) => ({
    rowNumber: index + 2,
    state: "matched" as const,
    raw: { quantity: "1", name: `Authored card ${index}` },
    value: { quantity: 1, name: `Authored card ${index}` },
    resolution: {
      state: "matched" as const,
      oracleId: { state: "known" as const, value: oracleId },
      printingId: englishPrintingId,
      canonicalName: `Authored card ${index}`,
      defaultPrinting: {
        state: "selected" as const,
        policy: "catalog-representative-v1" as const,
        requestedLanguage: "en",
        printingId: englishPrintingId,
        setCode: "tst",
        collectorNumber: String(index),
        language: "en",
        languageDefaulted: true,
      },
    },
    issues: [],
  }));
  const reviewRow: CollectionImportPreview["rows"][number] = {
    rowNumber: 503,
    state: "ambiguous",
    raw: { quantity: "1", name: "Authored ambiguous" },
    value: { quantity: 1, name: "Authored ambiguous" },
    resolution: {
      state: "ambiguous",
      reason: "name-matches-multiple-oracle-identities",
      candidates: [],
    },
    issues: [],
  };
  const preview = {
    format: "generic-collection-csv",
    adapterVersion: "generic-v1",
    sourceContentSha256: "a".repeat(64),
    contentSha256: "b".repeat(64),
    sourceBytes: 1,
    state: "needs-review",
    headers: ["quantity", "name"],
    normalizedHeaders: ["quantity", "name"],
    rows: [...selectedRows, reviewRow],
    summary: {
      sourceRows: 502,
      parsedQuantity: 502,
      matchedRows: 501,
      matchedQuantity: 501,
      ambiguousRows: 1,
      unresolvedRows: 0,
      invalidRows: 0,
      reviewQuantity: 1,
    },
    issues: [],
  } satisfies CollectionImportPreview;

  const compact = compactPreview(preview, null);
  expect(compact.reviewRows).toHaveLength(1);
  expect(compact.reviewRows[0]).toMatchObject({ rowNumber: 503, state: "ambiguous" });
  expect(compact.reviewRowCount).toBe(1);
  expect(compact.selectedPrintingRows).toHaveLength(500);
  expect(compact.selectedPrintingRowCount).toBe(501);
  expect(compact.selectedPrintingRows[0]).toMatchObject({
    rowNumber: 2,
    name: "Authored card 0",
    quantity: 1,
    oracleId,
    printingId: englishPrintingId,
    selection: "default",
    defaultPrinting: {
      state: "selected",
      policy: "catalog-representative-v1",
      printingId: englishPrintingId,
    },
  });
  expect(compact.selectedPrintingRows[0]).not.toHaveProperty("language");
  expect(compact.selectedPrintingRows[0]).not.toHaveProperty("finish");
});

it("projects the selected default and proves the legacy and named guarded apply paths", async () => {
  let fixture: Awaited<ReturnType<typeof createNamedCollectionFixture>> | undefined;
  let fixtureRoot: string | undefined;
  let artifact: Awaited<ReturnType<typeof beginArtifact>> | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let succeeded = false;
  let fixtureDisposition = "";

  try {
    fixture = await createNamedCollectionFixture({
      onCreated: async (root) => {
        fixtureRoot = root;
        artifact = await beginArtifact({
          root: projectRoot,
          path: root,
          kind: "runtime-proof",
          group: "idea78-default-printing-api",
          adoptEmpty: true,
          lifecycle: {
            ownerTicket: "IDEA78",
            producer: "collection-default-printings",
            purpose: "Authored production default-printing API acceptance",
            byteBudget: 64 * 1024 * 1024,
            releaseWhen: "producer-closed",
          },
        });
      },
    });
    const selected = await fixture.withLease((lease) => {
      const resolved = resolveCatalogReference(lease.connection, { name });
      assert.equal(resolved.state, "resolved");
      if (resolved.state !== "resolved" || resolved.oracleId.state !== "known") {
        throw new Error("Authored fixture name must resolve to a known Oracle identity");
      }
      return selectCatalogRepresentativePrinting(lease.connection, { oracleId: resolved.oracleId.value });
    });
    expect(selected).toMatchObject({ state: "selected", printingId: englishPrintingId });

    const registries: Array<{ printings: Array<{ printing_id: string }>; finishes: unknown[]; oracles: string[] }> = [];
    const writer: CatalogWriteStore = {
      async apply(lease, plan) {
        registries.push(plan.registry as (typeof registries)[number]);
        return fixture!.counted.writer.apply(lease, plan);
      },
    };
    app = await buildApp({
      catalogReadStore: fixture.counted.reader,
      catalogWriteStore: writer,
      serveWeb: false,
      imageCacheDirectory: false,
      catalogDatabasePath: false,
      now: () => new Date("2026-10-18T00:00:00.000Z"),
    });
    const health = await app.inject({ url: "/api/health" });
    expect(health.statusCode).toBe(200);
    const token = health.json().writeToken as string;
    const headers = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4310",
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    };
    const post = async (url: string, payload: unknown) => {
      const response = await app!.inject({ method: "POST", url, headers, payload });
      expect(response.headers["cache-control"]).toBe("no-store");
      return response;
    };

    const csv = `quantity,name\n2,${name}\n`;
    const fixtureBefore = await fixture.sourceState("fixture");
    const manualBefore = await fixture.sourceState("authored-manual");
    const originalRowsBefore = await fixture.originalRows();
    const snapshotBeforePreview = await fixture.takeSnapshot();
    const previewResponse = await post(previewUrl, { csv });
    expect(previewResponse.statusCode, previewResponse.body).toBe(200);
    assert.deepEqual(await fixture.takeSnapshot(), snapshotBeforePreview);
    const preview = previewResponse.json();
    expect(preview.sourceContentSha256).toBe(createHash("sha256").update(csv, "utf8").digest("hex"));
    expect(preview.contentSha256).toBe(preview.sourceContentSha256);
    expect(preview.summary).toMatchObject({
      sourceRows: 1,
      parsedQuantity: 2,
      matchedRows: 1,
      matchedQuantity: 2,
    });
    expect(preview.reviewRows).toEqual([]);
    expect(preview.hasWarnings).toBe(false);
    expect(preview.selectedPrintingRowCount).toBe(1);
    expect(preview.selectedPrintingRows).toEqual([
      {
        rowNumber: 2,
        name,
        quantity: 2,
        oracleId,
        printingId: englishPrintingId,
        selection: "default",
        defaultPrinting: {
          state: "selected",
          policy: "catalog-representative-v1",
          requestedLanguage: "en",
          printingId: englishPrintingId,
          setCode: "tst",
          collectorNumber: "002a",
          language: "en",
          languageDefaulted: true,
        },
      },
    ]);
    expect(preview.selectedPrintingRows[0]).not.toHaveProperty("language");
    expect(preview.selectedPrintingRows[0]).not.toHaveProperty("finish");

    const unavailableResponse = await post(previewUrl, { csv: `quantity,name,language\n1,${name},ko\n` });
    expect(unavailableResponse.statusCode, unavailableResponse.body).toBe(200);
    expect(unavailableResponse.json().selectedPrintingRows).toEqual([
      {
        rowNumber: 2,
        name,
        quantity: 1,
        oracleId,
        selection: "default",
        defaultPrinting: {
          state: "unavailable",
          policy: "catalog-representative-v1",
          reason: "language-not-supported",
          requestedLanguage: "ko",
          languageDefaulted: false,
        },
        language: "ko",
      },
    ]);
    expect(unavailableResponse.json().selectedPrintingRows[0]).not.toHaveProperty("printingId");
    expect(unavailableResponse.json().selectedPrintingRows[0]).not.toHaveProperty("finish");

    const applyPayload = {
      csv,
      format: preview.format,
      contentSha256: preview.contentSha256,
      expectedActiveSnapshotId: preview.expectedActiveSnapshotId,
      expectedCatalogReview: preview.expectedCatalogReview,
    };
    const applyResponse = await post(applyUrl, applyPayload);
    expect(applyResponse.statusCode, applyResponse.body).toBe(200);
    const applied = applyResponse.json();
    expect(applied).toMatchObject({
      state: "applied",
      contentSha256: preview.contentSha256,
      sourceContentSha256: preview.sourceContentSha256,
      rows: 1,
      quantity: 2,
    });
    expect(applied.collection.items[0]).toMatchObject({
      cardName: name,
      printingId: englishPrintingId,
      finish: "nonfoil",
      language: "en",
      condition: "near_mint",
      quantity: 2,
      comparisonPrice: { state: "known", amount: "3.25", currency: "USD" },
    });
    expect(registries).toHaveLength(1);
    expect(registries[0]!.printings).toContainEqual(expect.objectContaining({ printing_id: englishPrintingId }));
    expect(registries[0]!.finishes).toEqual([{ printing_id: englishPrintingId, finish: "nonfoil" }]);
    expect(registries[0]!.oracles).toContain(oracleId);

    const persisted = await fixture.withLease((lease) => {
      const sqlite = lease.connection.sqlite;
      const batch = sqlite
        .prepare(
          "SELECT id, content_sha256, source_content_sha256, adapter_version FROM import_batches WHERE source_namespace=? AND content_sha256=?",
        )
        .get(collectionSource, preview.contentSha256) as
        | {
            id: string;
            content_sha256: string;
            source_content_sha256: string;
            adapter_version: string;
          }
        | undefined;
      assert(batch, "Applied batch must exist");
      const row = sqlite
        .prepare(
          "SELECT row_ordinal, raw_values_json, resolution_json, resolved_oracle_id, resolved_printing_id FROM import_rows WHERE batch_id=?",
        )
        .get(batch.id) as
        | {
            row_ordinal: number;
            raw_values_json: string;
            resolution_json: string;
            resolved_oracle_id: string | null;
            resolved_printing_id: string | null;
          }
        | undefined;
      assert(row, "Applied row must exist");
      const lot = sqlite
        .prepare(`
        SELECT lot.printing_id, lot.oracle_id, lot.finish, lot.language, lot.quantity, lot.condition,
          lot.source_kind, lot.import_batch_id
        FROM collection_source_heads head
        JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id
        JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
        WHERE head.source_namespace=?
      `)
        .get(collectionSource) as
        | {
            printing_id: string | null;
            oracle_id: string | null;
            finish: string | null;
            language: string | null;
            quantity: number;
            condition: string;
            source_kind: string;
            import_batch_id: string | null;
          }
        | undefined;
      assert(lot, "Applied lot must exist");
      return {
        batch,
        row,
        lot,
        source: sqlite
          .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
          .get(collectionSource) as { active_snapshot_id: string },
      };
    });
    expect(persisted.batch).toMatchObject({
      content_sha256: preview.contentSha256,
      source_content_sha256: preview.sourceContentSha256,
      adapter_version: "generic-v1",
    });
    expect(JSON.parse(persisted.row.raw_values_json)).toEqual({ quantity: "2", name });
    expect(JSON.parse(persisted.row.resolution_json)).toMatchObject({
      sourceRowNumber: 2,
      resolution: {
        state: "matched",
        oracleId: { state: "known", value: oracleId },
        printingId: englishPrintingId,
        defaultPrinting: {
          state: "selected",
          policy: "catalog-representative-v1",
          printingId: englishPrintingId,
        },
      },
    });
    expect(JSON.parse(persisted.row.resolution_json).correction).toBeUndefined();
    expect(persisted.row.resolved_oracle_id).toBe(oracleId);
    expect(persisted.row.resolved_printing_id).toBe(englishPrintingId);
    expect(persisted.lot).toMatchObject({
      printing_id: englishPrintingId,
      oracle_id: oracleId,
      finish: "nonfoil",
      language: "en",
      quantity: 2,
      condition: "near_mint",
      source_kind: "import",
      import_batch_id: persisted.batch.id,
    });
    expect(persisted.source.active_snapshot_id).toBe(applied.snapshotId);
    const sourceAfter = await fixture.sourceState(collectionSource);
    expect(sourceAfter.head).toBe(applied.snapshotId);
    expect(sourceAfter.batches).toHaveLength(1);
    expect(sourceAfter.snapshots).toHaveLength(1);
    expect(sourceAfter.lots).toHaveLength(1);
    assert.deepEqual(await fixture.sourceState("fixture"), fixtureBefore);
    assert.deepEqual(await fixture.sourceState("authored-manual"), manualBefore);
    assert.deepEqual(await fixture.originalRows(), originalRowsBefore);

    const repeatPreviewResponse = await post(previewUrl, { csv });
    expect(repeatPreviewResponse.statusCode, repeatPreviewResponse.body).toBe(200);
    const repeatPreview = repeatPreviewResponse.json();
    expect(repeatPreview.expectedActiveSnapshotId).toBe(applied.snapshotId);
    expect(repeatPreview.contentSha256).toBe(preview.contentSha256);
    expect(repeatPreview.selectedPrintingRows[0]).toMatchObject({
      printingId: englishPrintingId,
      selection: "default",
    });
    const repeatResponse = await post(applyUrl, {
      csv,
      format: repeatPreview.format,
      contentSha256: repeatPreview.contentSha256,
      expectedActiveSnapshotId: repeatPreview.expectedActiveSnapshotId,
      expectedCatalogReview: repeatPreview.expectedCatalogReview,
    });
    expect(repeatResponse.statusCode, repeatResponse.body).toBe(200);
    const repeated = repeatResponse.json();
    expect(repeated).toMatchObject({ state: "applied", quantity: 2 });
    const afterRepeat = await fixture.sourceState(collectionSource);
    expect(afterRepeat.head).toBe(repeated.snapshotId);
    expect(afterRepeat.batches).toHaveLength(2);
    expect(afterRepeat.snapshots).toHaveLength(2);
    expect(afterRepeat.lots).toHaveLength(2);

    const correctionPreviewResponse = await post(previewUrl, {
      csv,
      corrections: [{ rowNumber: 2, printingId: japanesePrintingId }],
    });
    expect(correctionPreviewResponse.statusCode, correctionPreviewResponse.body).toBe(200);
    const correctionPreview = correctionPreviewResponse.json();
    expect(correctionPreview.sourceContentSha256).toBe(preview.sourceContentSha256);
    expect(correctionPreview.contentSha256).not.toBe(preview.contentSha256);
    expect(correctionPreview.hasWarnings).toBe(true);
    expect(correctionPreview.selectedPrintingRows).toEqual([
      {
        rowNumber: 2,
        name,
        quantity: 2,
        oracleId,
        printingId: japanesePrintingId,
        selection: "explicit-correction",
        correction: { rowNumber: 2, printingId: japanesePrintingId },
      },
    ]);
    expect(correctionPreview.selectedPrintingRows[0]).not.toHaveProperty("defaultPrinting");
    expect(correctionPreview.selectedPrintingRows[0]).not.toHaveProperty("setCode");
    expect(correctionPreview.selectedPrintingRows[0]).not.toHaveProperty("collectorNumber");
    expect(correctionPreview.selectedPrintingRows[0]).not.toHaveProperty("language");
    expect(correctionPreview.selectedPrintingRows[0]).not.toHaveProperty("finish");

    const correctionResponse = await post(applyUrl, {
      csv,
      format: correctionPreview.format,
      contentSha256: correctionPreview.contentSha256,
      expectedActiveSnapshotId: correctionPreview.expectedActiveSnapshotId,
      expectedCatalogReview: correctionPreview.expectedCatalogReview,
      corrections: [{ rowNumber: 2, printingId: japanesePrintingId }],
      acknowledgeWarnings: true,
    });
    expect(correctionResponse.statusCode, correctionResponse.body).toBe(200);
    const corrected = correctionResponse.json();
    expect(corrected.state).toBe("applied");
    expect(corrected.snapshotId).not.toBe(applied.snapshotId);
    const correctedState = await fixture.sourceState(collectionSource);
    expect(correctedState.snapshots).toHaveLength(3);
    expect(correctedState.batches).toHaveLength(3);
    expect(correctedState.lots).toHaveLength(3);
    const correctedPersisted = await fixture.withLease((lease) => {
      const sqlite = lease.connection.sqlite;
      const lot = sqlite
        .prepare(`
        SELECT lot.printing_id, lot.finish, lot.language, lot.quantity, lot.condition
        FROM collection_source_heads head
        JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id
        JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
        WHERE head.source_namespace=? AND lot.printing_id=?
      `)
        .get(collectionSource, japanesePrintingId) as {
        printing_id: string;
        finish: string | null;
        language: string | null;
        quantity: number;
        condition: string;
      };
      const row = sqlite
        .prepare("SELECT raw_values_json, resolution_json FROM import_rows WHERE batch_id=?")
        .get(
          (
            sqlite
              .prepare("SELECT id FROM import_batches WHERE source_namespace=? AND content_sha256=?")
              .get(collectionSource, correctionPreview.contentSha256) as { id: string }
          ).id,
        ) as { raw_values_json: string; resolution_json: string };
      return { lot, row };
    });
    expect(correctedPersisted.lot).toMatchObject({
      printing_id: japanesePrintingId,
      finish: "nonfoil",
      language: "ja",
      quantity: 2,
      condition: "near_mint",
    });
    expect(JSON.parse(correctedPersisted.row.raw_values_json)).toEqual({ quantity: "2", name });
    expect(JSON.parse(correctedPersisted.row.resolution_json)).toMatchObject({
      correction: { rowNumber: 2, printingId: japanesePrintingId },
      resolution: { printingId: japanesePrintingId },
    });
    expect(JSON.parse(correctedPersisted.row.resolution_json).resolution).not.toHaveProperty("defaultPrinting");

    const staleResponse = await post(applyUrl, applyPayload);
    expect(staleResponse.statusCode, staleResponse.body).toBe(409);
    assert.deepEqual(await fixture.sourceState(collectionSource), correctedState);

    const beforeNamed = {
      primary: await fixture.sourceState(collectionSource),
      fixture: await fixture.sourceState("fixture"),
      manual: await fixture.sourceState("authored-manual"),
      a: await fixture.sourceState(fixture.ids.nsA),
      b: await fixture.sourceState(fixture.ids.nsB),
    };
    const namedPreviewResponse = await post(namedPreviewUrl, {
      csv,
      destination: { kind: "new", name: "Fixture Defaults" },
      format: "auto",
    });
    expect(namedPreviewResponse.statusCode, namedPreviewResponse.body).toBe(200);
    const namedPreview = namedPreviewResponse.json();
    expect(namedPreview).toMatchObject({
      state: "ready",
      destination: { kind: "new", name: "Fixture Defaults" },
      expectedActiveSnapshotId: null,
      mode: "import-replace",
    });
    expect(namedPreview.expectedCatalogReview).toEqual({
      version: 1,
      storeId: expect.any(String),
      generationId: expect.any(String),
      dependencySetId: expect.any(String),
      activationSequence: expect.any(String),
      referenceEpoch: expect.any(String),
      gateRevision: expect.any(String),
      sourceSnapshotId: expect.any(String),
    });
    expect(namedPreview.destination.proposedCollectionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(namedPreview.destinationReviewFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(namedPreview.preview.contentSha256).toBe(preview.contentSha256);
    expect(namedPreview.preview.sourceContentSha256).toBe(preview.sourceContentSha256);
    expect(namedPreview.preview.reviewRows).toEqual([]);
    expect(namedPreview.preview.selectedPrintingRows).toEqual(preview.selectedPrintingRows);
    expect(namedPreview.preview.hasWarnings).toBe(false);

    const namedApplyBody = {
      csv,
      destination: namedPreview.destination,
      contentSha256: namedPreview.preview.contentSha256,
      sourceContentSha256: namedPreview.preview.sourceContentSha256,
      destinationReviewFingerprint: namedPreview.destinationReviewFingerprint,
      expectedActiveSnapshotId: namedPreview.expectedActiveSnapshotId,
      expectedCatalogReview: namedPreview.expectedCatalogReview,
      format: "auto",
    };
    const namedApplyResponse = await post(namedApplyUrl, namedApplyBody);
    expect(namedApplyResponse.statusCode, namedApplyResponse.body).toBe(200);
    const namedApplied = namedApplyResponse.json();
    expect(namedApplied).toMatchObject({
      state: "applied",
      collectionId: namedPreview.destination.proposedCollectionId,
      destinationKind: "new",
      contentSha256: namedPreview.preview.contentSha256,
      sourceContentSha256: namedPreview.preview.sourceContentSha256,
      rows: 1,
      quantity: 2,
    });
    expect(registries.at(-1)!.printings).toContainEqual(expect.objectContaining({ printing_id: englishPrintingId }));
    expect(registries.at(-1)!.finishes).toEqual([{ printing_id: englishPrintingId, finish: "nonfoil" }]);
    const namedIdentity = await fixture.withLease((lease) => {
      const identity = lease.connection.sqlite
        .prepare("SELECT id, source_namespace, display_name FROM named_collections WHERE id=?")
        .get(namedApplied.collectionId) as { id: string; source_namespace: string; display_name: string } | undefined;
      assert(identity, "Named destination identity must exist");
      return identity;
    });
    expect(namedIdentity.display_name).toBe("Fixture Defaults");
    expect(namedIdentity.source_namespace).toMatch(/^collection-[0-9a-f-]{36}$/u);
    const namedSource = await fixture.sourceState(namedIdentity.source_namespace);
    expect(namedSource.head).toBe(namedApplied.snapshotId);
    expect(namedSource.batches).toHaveLength(1);
    expect(namedSource.snapshots).toHaveLength(1);
    expect(namedSource.lots).toHaveLength(1);
    expect(namedSource.lots[0]).toMatchObject({
      printing_id: englishPrintingId,
      oracle_id: oracleId,
      finish: "nonfoil",
      language: "en",
      quantity: 2,
      condition: "near_mint",
      source_kind: "import",
    });
    const overviewResponse = await app.inject({
      method: "GET",
      url: "/api/collection/named/collections",
      headers,
    });
    expect(overviewResponse.statusCode, overviewResponse.body).toBe(200);
    expect(
      overviewResponse
        .json()
        .collections.find(
          (collection: { collectionId: string }) => collection.collectionId === namedApplied.collectionId,
        ),
    ).toMatchObject({
      totalQuantity: 2,
      currentValue: {
        state: "known",
        amount: "6.50",
        currency: "USD",
        pricedLots: 1,
        pricedQuantity: 2,
      },
    });
    const namedPersistence = await fixture.withLease((lease) => {
      const sqlite = lease.connection.sqlite;
      const batch = sqlite
        .prepare(
          "SELECT id, content_sha256, source_content_sha256 FROM import_batches WHERE source_namespace=? AND content_sha256=?",
        )
        .get(namedIdentity.source_namespace, namedPreview.preview.contentSha256) as
        | { id: string; content_sha256: string; source_content_sha256: string }
        | undefined;
      assert(batch, "Named applied batch must exist");
      const row = sqlite
        .prepare("SELECT raw_values_json, resolution_json FROM import_rows WHERE batch_id=?")
        .get(batch.id) as { raw_values_json: string; resolution_json: string } | undefined;
      assert(row, "Named applied row must exist");
      return { batch, row };
    });
    expect(namedPersistence.batch).toMatchObject({
      content_sha256: namedPreview.preview.contentSha256,
      source_content_sha256: namedPreview.preview.sourceContentSha256,
    });
    expect(JSON.parse(namedPersistence.row.raw_values_json)).toEqual({ quantity: "2", name });
    expect(JSON.parse(namedPersistence.row.resolution_json)).toMatchObject({
      resolution: {
        printingId: englishPrintingId,
        defaultPrinting: {
          state: "selected",
          policy: "catalog-representative-v1",
          printingId: englishPrintingId,
        },
      },
    });

    // D111: the real binder export route writes the neutral CSV with catalog
    // facts and known lot attributes; the file re-imports to another binder.
    const exportedResponse = await app.inject({
      method: "GET",
      url: `/api/collection/named/collections/${namedApplied.collectionId}/export.csv?format=generic-collection-csv`,
      headers,
    });
    expect(exportedResponse.statusCode, exportedResponse.body).toBe(200);
    expect(exportedResponse.headers["x-mtg-tool-export-format"]).toBe("generic-collection-csv");
    const exportedCsv = exportedResponse.body;
    expect(exportedCsv).toContain(
      "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,Scryfall ID,Purchase price,Condition,Language,Purchase price currency,Added,text_encoding",
    );
    expect(exportedCsv).not.toContain("ManaBox ID");
    const exportedFields = exportedCsv.trim().split("\r\n")[1]!.split(",");
    expect(exportedFields[1]).toBe("TST");
    expect(exportedFields[2]).toBe("Test Fixture Set");
    expect(exportedFields[3]).toBe("002a");
    expect(exportedFields.slice(4, 6)).toEqual(["normal", ""]);
    expect(exportedFields[6]).toBe("2");
    expect(exportedFields[7]).toBe(englishPrintingId);
    expect(exportedFields.slice(8, 13)).toEqual(["", "near_mint", "en", "", ""]);

    const roundTripPreviewResponse = await post(namedPreviewUrl, {
      csv: exportedCsv,
      destination: { kind: "new", name: "Fixture Neutral Round Trip" },
      format: "auto",
    });
    expect(roundTripPreviewResponse.statusCode, roundTripPreviewResponse.body).toBe(200);
    const roundTripPreview = roundTripPreviewResponse.json();
    const roundTripName = "Fixture Neutral Round Trip";
    expect(roundTripPreview).toMatchObject({
      state: "ready",
      destination: { kind: "new", name: roundTripName },
      preview: { format: "generic-collection-csv", hasWarnings: false },
    });
    expect(roundTripPreview.preview.selectedPrintingRows).toEqual([]);
    expect(roundTripPreview.preview.reviewRows).toEqual([]);
    const roundTripApplyResponse = await post(namedApplyUrl, {
      csv: exportedCsv,
      destination: roundTripPreview.destination,
      contentSha256: roundTripPreview.preview.contentSha256,
      sourceContentSha256: roundTripPreview.preview.sourceContentSha256,
      destinationReviewFingerprint: roundTripPreview.destinationReviewFingerprint,
      expectedActiveSnapshotId: roundTripPreview.expectedActiveSnapshotId,
      expectedCatalogReview: roundTripPreview.expectedCatalogReview,
      format: "auto",
    });
    expect(roundTripApplyResponse.statusCode, roundTripApplyResponse.body).toBe(200);
    const roundTripApplied = roundTripApplyResponse.json();
    expect(roundTripApplied).toMatchObject({ state: "applied", rows: 1, quantity: 2 });
    const roundTripIdentity = await fixture.withLease((lease) => {
      const identity = lease.connection.sqlite
        .prepare("SELECT source_namespace FROM named_collections WHERE id=?")
        .get(roundTripPreview.destination.proposedCollectionId) as { source_namespace: string } | undefined;
      assert(identity, "Round-trip destination identity must exist");
      return identity;
    });
    const roundTripSource = await fixture.sourceState(roundTripIdentity.source_namespace);
    expect(roundTripSource.lots).toHaveLength(1);
    expect(roundTripSource.lots[0]).toMatchObject({
      printing_id: englishPrintingId,
      finish: "nonfoil",
      language: "en",
      quantity: 2,
      condition: "near_mint",
    });

    const applyNamedCsv = async (csvInput: string, destinationName: string) => {
      const namedPreviewResponse = await post(namedPreviewUrl, {
        csv: csvInput,
        destination: { kind: "new", name: destinationName },
        format: "auto",
      });
      expect(namedPreviewResponse.statusCode, namedPreviewResponse.body).toBe(200);
      const namedPreview = namedPreviewResponse.json();
      const namedApplyResponse = await post(namedApplyUrl, {
        csv: csvInput,
        destination: namedPreview.destination,
        contentSha256: namedPreview.preview.contentSha256,
        sourceContentSha256: namedPreview.preview.sourceContentSha256,
        destinationReviewFingerprint: namedPreview.destinationReviewFingerprint,
        expectedActiveSnapshotId: namedPreview.expectedActiveSnapshotId,
        expectedCatalogReview: namedPreview.expectedCatalogReview,
        format: "auto",
      });
      expect(namedApplyResponse.statusCode, namedApplyResponse.body).toBe(200);
      return { preview: namedPreview, applied: namedApplyResponse.json() };
    };

    // A CSV row with its own condition, language and printing keeps all three.
    const supplied = await applyNamedCsv(
      `quantity,name,scryfall_id,condition,language,finish\n1,${name},${japanesePrintingId},played,ja,etched\n`,
      "Fixture Supplied Facts",
    );
    const suppliedPage = await app.inject({
      method: "GET",
      url: `/api/collection/named/collections/${supplied.applied.collectionId}`,
      headers,
    });
    expect(suppliedPage.statusCode, suppliedPage.body).toBe(200);
    expect(suppliedPage.json().items[0]).toMatchObject({
      printingId: japanesePrintingId,
      finish: "etched",
      condition: "played",
      language: "ja",
      quantity: 1,
    });

    // A printing without a Scryfall price is explicitly unpriced, never zero.
    const unpriced = await applyNamedCsv(
      `quantity,name,scryfall_id\n1,Fixture Extra,20000000-0000-4000-8000-000000000003\n`,
      "Fixture Unpriced",
    );
    const unpricedPage = await app.inject({
      method: "GET",
      url: `/api/collection/named/collections/${unpriced.applied.collectionId}`,
      headers,
    });
    expect(unpricedPage.statusCode, unpricedPage.body).toBe(200);
    expect(unpricedPage.json().items[0]).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000003",
      finish: "nonfoil",
      condition: "near_mint",
      language: "en",
      comparisonPrice: { state: "missing" },
    });
    const unpricedOverview = await app.inject({
      method: "GET",
      url: "/api/collection/named/collections",
      headers,
    });
    expect(unpricedOverview.statusCode, unpricedOverview.body).toBe(200);
    expect(
      unpricedOverview
        .json()
        .collections.find(
          (collection: { collectionId: string }) => collection.collectionId === unpriced.applied.collectionId,
        ),
    ).toMatchObject({
      totalQuantity: 1,
      currentValue: { state: "unknown", pricedLots: 0, pricedQuantity: 0 },
    });

    const existingDestination = { kind: "existing" as const, collectionId: namedApplied.collectionId };
    const repeatNamedPreviewResponse = await post(namedPreviewUrl, {
      csv,
      destination: existingDestination,
      format: "auto",
    });
    expect(repeatNamedPreviewResponse.statusCode, repeatNamedPreviewResponse.body).toBe(200);
    const repeatNamedPreview = repeatNamedPreviewResponse.json();
    expect(repeatNamedPreview.destination).toEqual(existingDestination);
    expect(repeatNamedPreview.expectedActiveSnapshotId).toBe(namedApplied.snapshotId);
    expect(repeatNamedPreview.preview.contentSha256).toBe(namedPreview.preview.contentSha256);
    expect(repeatNamedPreview.preview.sourceContentSha256).toBe(namedPreview.preview.sourceContentSha256);
    expect(repeatNamedPreview.preview.selectedPrintingRows).toEqual(namedPreview.preview.selectedPrintingRows);
    const repeatNamedApplyResponse = await post(namedApplyUrl, {
      csv,
      destination: repeatNamedPreview.destination,
      contentSha256: repeatNamedPreview.preview.contentSha256,
      sourceContentSha256: repeatNamedPreview.preview.sourceContentSha256,
      destinationReviewFingerprint: repeatNamedPreview.destinationReviewFingerprint,
      expectedActiveSnapshotId: repeatNamedPreview.expectedActiveSnapshotId,
      expectedCatalogReview: repeatNamedPreview.expectedCatalogReview,
      format: "auto",
    });
    expect(repeatNamedApplyResponse.statusCode, repeatNamedApplyResponse.body).toBe(200);
    const repeatedNamed = repeatNamedApplyResponse.json();
    expect(repeatedNamed).toMatchObject({
      state: "applied",
      collectionId: namedApplied.collectionId,
      destinationKind: "existing",
    });
    expect(repeatedNamed.snapshotId).not.toBe(namedApplied.snapshotId);
    const afterRepeatNamed = await fixture.sourceState(namedIdentity.source_namespace);
    expect(afterRepeatNamed.batches).toHaveLength(2);
    expect(afterRepeatNamed.snapshots).toHaveLength(2);
    expect(afterRepeatNamed.lots).toHaveLength(2);

    const namedCorrectionPreviewResponse = await post(namedPreviewUrl, {
      csv,
      destination: existingDestination,
      format: "auto",
      corrections: [{ rowNumber: 2, printingId: japanesePrintingId }],
    });
    expect(namedCorrectionPreviewResponse.statusCode, namedCorrectionPreviewResponse.body).toBe(200);
    const namedCorrectionPreview = namedCorrectionPreviewResponse.json();
    expect(namedCorrectionPreview.destination).toEqual(existingDestination);
    expect(namedCorrectionPreview.expectedActiveSnapshotId).toBe(repeatedNamed.snapshotId);
    expect(namedCorrectionPreview.preview.sourceContentSha256).toBe(preview.sourceContentSha256);
    expect(namedCorrectionPreview.preview.contentSha256).not.toBe(preview.contentSha256);
    expect(namedCorrectionPreview.preview.hasWarnings).toBe(true);
    expect(namedCorrectionPreview).not.toHaveProperty("warnings");
    expect(namedCorrectionPreview.preview.selectedPrintingRows).toEqual([
      {
        rowNumber: 2,
        name,
        quantity: 2,
        oracleId,
        printingId: japanesePrintingId,
        selection: "explicit-correction",
        correction: { rowNumber: 2, printingId: japanesePrintingId },
      },
    ]);
    const namedCorrectionBody = {
      csv,
      destination: namedCorrectionPreview.destination,
      contentSha256: namedCorrectionPreview.preview.contentSha256,
      sourceContentSha256: namedCorrectionPreview.preview.sourceContentSha256,
      destinationReviewFingerprint: namedCorrectionPreview.destinationReviewFingerprint,
      expectedActiveSnapshotId: namedCorrectionPreview.expectedActiveSnapshotId,
      expectedCatalogReview: namedCorrectionPreview.expectedCatalogReview,
      format: "auto",
      corrections: [{ rowNumber: 2, printingId: japanesePrintingId }],
      acknowledgeWarnings: true,
    };
    const beforeNamedRefusal = await fixture.takeSnapshot();
    const tamperedFingerprintResponse = await post(namedApplyUrl, {
      ...namedCorrectionBody,
      destinationReviewFingerprint: "0".repeat(64),
    });
    expect(tamperedFingerprintResponse.statusCode, tamperedFingerprintResponse.body).toBe(409);
    expect(tamperedFingerprintResponse.json().code).toBe("destination-review-stale");
    assert.deepEqual(await fixture.takeSnapshot(), beforeNamedRefusal);
    const oldHeadResponse = await post(namedApplyUrl, {
      ...namedCorrectionBody,
      expectedActiveSnapshotId: null,
    });
    expect(oldHeadResponse.statusCode, oldHeadResponse.body).toBe(409);
    expect(oldHeadResponse.json().code).toBe("destination-review-stale");
    assert.deepEqual(await fixture.takeSnapshot(), beforeNamedRefusal);

    const namedCorrectionApplyResponse = await post(namedApplyUrl, namedCorrectionBody);
    expect(namedCorrectionApplyResponse.statusCode, namedCorrectionApplyResponse.body).toBe(200);
    const namedCorrectionApplied = namedCorrectionApplyResponse.json();
    expect(namedCorrectionApplied).toMatchObject({
      state: "applied",
      collectionId: namedApplied.collectionId,
      destinationKind: "existing",
      contentSha256: namedCorrectionPreview.preview.contentSha256,
      sourceContentSha256: namedCorrectionPreview.preview.sourceContentSha256,
      rows: 1,
      quantity: 2,
    });
    expect(namedCorrectionApplied.snapshotId).not.toBe(namedApplied.snapshotId);
    const correctedNamedSource = await fixture.sourceState(namedIdentity.source_namespace);
    expect(correctedNamedSource.head).toBe(namedCorrectionApplied.snapshotId);
    expect(correctedNamedSource.batches).toHaveLength(3);
    expect(correctedNamedSource.snapshots).toHaveLength(3);
    expect(correctedNamedSource.lots).toHaveLength(3);
    expect(correctedNamedSource.lots.find((lot) => lot.printing_id === japanesePrintingId)).toMatchObject({
      printing_id: japanesePrintingId,
      finish: "nonfoil",
      language: "ja",
      quantity: 2,
      condition: "near_mint",
    });
    const namedCorrectionPersistence = await fixture.withLease((lease) => {
      const sqlite = lease.connection.sqlite;
      const batch = sqlite
        .prepare(
          "SELECT id, content_sha256, source_content_sha256 FROM import_batches WHERE source_namespace=? AND content_sha256=?",
        )
        .get(namedIdentity.source_namespace, namedCorrectionPreview.preview.contentSha256) as
        | { id: string; content_sha256: string; source_content_sha256: string }
        | undefined;
      assert(batch, "Named correction batch must exist");
      const row = sqlite
        .prepare("SELECT raw_values_json, resolution_json FROM import_rows WHERE batch_id=?")
        .get(batch.id) as { raw_values_json: string; resolution_json: string } | undefined;
      assert(row, "Named correction row must exist");
      return { batch, row };
    });
    expect(namedCorrectionPersistence.batch).toMatchObject({
      content_sha256: namedCorrectionPreview.preview.contentSha256,
      source_content_sha256: namedCorrectionPreview.preview.sourceContentSha256,
    });
    expect(JSON.parse(namedCorrectionPersistence.row.raw_values_json)).toEqual({ quantity: "2", name });
    expect(JSON.parse(namedCorrectionPersistence.row.resolution_json)).toMatchObject({
      correction: { rowNumber: 2, printingId: japanesePrintingId },
      resolution: { printingId: japanesePrintingId },
    });
    expect(JSON.parse(namedCorrectionPersistence.row.resolution_json).resolution).not.toHaveProperty("defaultPrinting");

    assert.deepEqual(await fixture.sourceState(collectionSource), beforeNamed.primary);
    assert.deepEqual(await fixture.sourceState("fixture"), beforeNamed.fixture);
    assert.deepEqual(await fixture.sourceState("authored-manual"), beforeNamed.manual);
    assert.deepEqual(await fixture.sourceState(fixture.ids.nsA), beforeNamed.a);
    assert.deepEqual(await fixture.sourceState(fixture.ids.nsB), beforeNamed.b);

    expect(fixture.counted.counters.releases).toBe(fixture.counted.counters.acquisitions);
    await app.close();
    app = undefined;
    expect(fixture.counted.counters.releases).toBe(fixture.counted.counters.acquisitions);
    succeeded = true;
  } finally {
    await app?.close();
    fixture?.stores.close();
    if (artifact) {
      await finishArtifact(projectRoot, artifact.id, succeeded ? "passed" : "failed");
      const maintenance = await maintainArtifacts(projectRoot);
      const receipt = maintenance.results?.find((entry: { id?: string }) => entry.id === artifact!.id);
      if (!receipt) {
        fixtureDisposition = `missing-receipt:${fixtureRoot ?? "unknown"}`;
      } else if (receipt.action === "moved") {
        await stat(receipt.destination);
        fixtureDisposition = `quarantined:${receipt.destination}`;
      } else {
        fixtureDisposition = `blocked:${receipt.reason ?? "unknown"}:${fixtureRoot ?? "unknown"}`;
      }
      console.log(`IDEA78 fixture disposition: ${fixtureDisposition}`);
    }
  }
}, 180_000);
