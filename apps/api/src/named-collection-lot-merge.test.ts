import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { namedCollectionLotMergePreviewSchema, namedCollectionLotMergeResponseSchema } from "@mtg-tool/shared";
import type { FastifyInstance, InjectOptions } from "fastify";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "../../../packages/data/scripts/catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "../../../packages/data/scripts/catalog-production-composition-backup.js";
import { createNamedCollectionFixture } from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { sha256File } from "../../../packages/data/src/backup.js";
import { buildApp } from "./app.js";

const childFlag = "--authored-card-merge-child";

async function runChild() {
  const fixture = await createNamedCollectionFixture();
  let app: FastifyInstance | undefined;
  let stores: Awaited<ReturnType<typeof openProductionApplicationStores>> | undefined;
  try {
    const oldHandle = await readProductionApplicationHandle(
      fixture.paths.namedCheckpoint,
      fixture.pins.namedCheckpoint,
    );
    const backupDirectory = join(fixture.root, "lot-backup");
    const destinationDirectory = join(fixture.root, "lot-upgrade");
    await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: backupDirectory });
    await restoreProductionCompositionBackup({
      ...oldHandle,
      backupDirectory,
      destinationDirectory,
      inventoryLotProxyUpgrade: { backupManifestSha256: await sha256File(join(backupDirectory, "backup.json")) },
    });
    const checkpoint = join(destinationDirectory, "restoration.json");
    stores = await openProductionApplicationStores(
      await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint)),
    );
    app = await buildApp({
      catalogDatabasePath: false,
      catalogReadStore: stores.reader,
      catalogWriteStore: stores.writer,
      serveWeb: false,
      imageCacheDirectory: false,
    });
    const health = await app.inject({ url: "/api/health" });
    assert.equal(health.statusCode, 200, health.body);
    const headers = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4311",
      "x-mtg-tool-write-token": health.json().writeToken as string,
    };
    const request = async (status: number, options: InjectOptions) => {
      const response = await app!.inject({ ...options, headers });
      assert.equal(response.statusCode, status, `${options.url}: ${response.body}`);
      assert.equal(response.headers["cache-control"], "no-store");
      return response;
    };
    const collectionId = fixture.ids.idA;
    const binderUrl = `/api/collection/named/collections/${collectionId}`;
    const previewUrl = `${binderUrl}/merge-cards/preview`;
    const applyUrl = `${binderUrl}/merge-cards/apply`;
    const loadReview = async () =>
      namedCollectionLotMergePreviewSchema.parse((await request(200, { url: previewUrl })).json());
    async function importCopies(csv: string) {
      const preview = (
        await request(200, {
          method: "POST",
          url: "/api/collection/named/import/preview",
          payload: { csv, destination: { kind: "existing", collectionId } },
        })
      ).json();
      await request(200, {
        method: "POST",
        url: "/api/collection/named/import/apply",
        payload: {
          csv,
          destination: preview.destination,
          contentSha256: preview.preview.contentSha256,
          sourceContentSha256: preview.preview.sourceContentSha256,
          destinationReviewFingerprint: preview.destinationReviewFingerprint,
          expectedActiveSnapshotId: preview.expectedActiveSnapshotId,
          expectedCatalogReview: preview.expectedCatalogReview,
        },
      });
    }
    await importCopies(fixture.csvA);
    assert.deepEqual((await loadReview()).groups, []);
    await importCopies(fixture.csvA);
    const firstReview = await loadReview();
    assert.equal(firstReview.groups.length, 1);
    assert.equal(firstReview.groups[0]?.lotCount, 2);
    assert.equal(firstReview.groups[0]?.quantity, 4);
    const name = firstReview.groups[0]!.displayName;
    const before = (await request(200, { url: `${binderUrl}/export.txt` })).body;
    assert.equal(before, `2 ${name}\r\n2 ${name}\r\n`);

    const forged = await request(409, {
      method: "POST",
      url: applyUrl,
      payload: { ...firstReview.review, expectedGroupsHash: "0".repeat(64) },
    });
    assert.equal(forged.json().code, "named-collection-lot-merge-stale");
    assert.deepEqual(await loadReview(), firstReview);
    const missingToken = await app.inject({
      method: "POST",
      url: applyUrl,
      payload: firstReview.review,
      headers: { host: headers.host, origin: headers.origin },
    });
    assert.equal(missingToken.statusCode, 403);

    const merged = namedCollectionLotMergeResponseSchema.parse(
      (await request(200, { method: "POST", url: applyUrl, payload: firstReview.review })).json(),
    );
    assert.equal(merged.mergedGroups, 1);
    assert.equal(merged.mergedCopies, 4);
    assert.notEqual(merged.snapshotId, firstReview.review.expectedActiveSnapshotId);
    assert.deepEqual((await loadReview()).groups, []);
    assert.equal((await request(200, { url: `${binderUrl}/export.txt` })).body, `4 ${name}\r\n`);
    const csv = (await request(200, { url: `${binderUrl}/export.csv` })).body;
    assert.equal(csv.trim().split(/\r?\n/u).length, 2);
    assert(csv.includes(fixture.printingId), "Export retains the exact printing");

    const pricedCsv = (price: string, addedAt: string) =>
      `scryfall_id,quantity,finish,purchase_price,purchase_currency,added_at\n${fixture.printingId},1,foil,${price},USD,${addedAt}\n`;
    await importCopies(pricedCsv("1.00", "2026-01-01T00:00:00.000Z"));
    await importCopies(pricedCsv("1.01", "2026-02-01T00:00:00.000Z"));
    const pricedReview = await loadReview();
    assert.equal(pricedReview.groups.length, 1);
    assert.deepEqual(
      {
        lotCount: pricedReview.groups[0]?.lotCount,
        quantity: pricedReview.groups[0]?.quantity,
        purchasePriceAmount: pricedReview.groups[0]?.purchasePriceAmount,
        purchasePriceCurrency: pricedReview.groups[0]?.purchasePriceCurrency,
        acquiredAt: pricedReview.groups[0]?.acquiredAt,
      },
      {
        lotCount: 2,
        quantity: 2,
        purchasePriceAmount: "1.005",
        purchasePriceCurrency: "USD",
        acquiredAt: "2026-01-01T00:00:00.000Z",
      },
    );
    const pricedMerge = namedCollectionLotMergeResponseSchema.parse(
      (await request(200, { method: "POST", url: applyUrl, payload: pricedReview.review })).json(),
    );
    assert.equal(pricedMerge.mergedGroups, 1);
    assert.equal(pricedMerge.mergedCopies, 2);
    assert.deepEqual((await loadReview()).groups, []);
    const lease = await stores.reader.acquire();
    try {
      assert.deepEqual(
        lease.connection.sqlite
          .prepare(`
            SELECT lot.quantity, lot.purchase_price_amount, lot.purchase_price_currency, lot.acquired_at
            FROM collection_source_heads head
            JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
            JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
            WHERE head.source_namespace = ? AND lot.purchase_price_amount IS NOT NULL
          `)
          .get(fixture.ids.nsA),
        {
          quantity: 2,
          purchase_price_amount: "1.005",
          purchase_price_currency: "USD",
          acquired_at: "2026-01-01T00:00:00.000Z",
        },
      );
    } finally {
      lease.release();
    }
    assert((await request(200, { url: `${binderUrl}/export.csv` })).body.includes("1.005"));
    await request(409, { method: "POST", url: applyUrl, payload: firstReview.review });
  } finally {
    await app?.close();
    stores?.close();
    await fixture.dispose();
  }
}

if (process.argv.includes(childFlag)) {
  await runChild().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
} else {
  const { it, expect } = await import("vitest");
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "consolidates reviewed duplicate copies through the guarded production store",
    () => {
      const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        encoding: "utf8",
        // Hang guard only: this native child takes tens of seconds alone and much
        // longer while concurrent gates share the PC, so keep a 3x margin.
        timeout: 180_000,
      });
      expect(child.status, child.stderr || child.stdout || child.error?.message).toBe(0);
    },
    200_000,
  );
}
