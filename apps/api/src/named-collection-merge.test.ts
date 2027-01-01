// Start the native production fixture with SQLite URI support before the binding loads.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { prepareNamedCollectionMergeUserWrite } from "@mtg-tool/data";
import {
  namedCollectionCreateResponseSchema,
  namedCollectionMergeRequestSchema,
  namedCollectionMergeResponseSchema,
} from "@mtg-tool/shared";
import type { FastifyInstance, InjectOptions } from "fastify";
import { createNamedCollectionFixture } from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { readProductionApplicationHandle } from "../../../packages/data/scripts/catalog-production-application.js";
import {
  openProductionCompositionReadStore,
  openProductionCompositionWriteStore,
} from "../../../packages/data/src/catalog-production-composition-read-store.js";
import { buildApp } from "./app.js";

const childFlag = "--authored-binder-merge-child";
const timestamp = "2026-11-29T06:00:00.000Z";

async function runChild() {
  const fixture = await createNamedCollectionFixture();
  let app: FastifyInstance | undefined;
  let reader: Awaited<ReturnType<typeof openProductionCompositionReadStore>> | undefined;
  let writer: ReturnType<typeof openProductionCompositionWriteStore> | undefined;
  try {
    const handle = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
    let captures = 0;
    reader = await openProductionCompositionReadStore({
      ...handle,
      onPerformanceStage(stage) {
        if (stage === "reference-capture") captures += 1;
      },
    });
    writer = openProductionCompositionWriteStore(handle);
    app = await buildApp({
      catalogDatabasePath: false,
      catalogReadStore: reader,
      catalogWriteStore: writer,
      serveWeb: false,
      imageCacheDirectory: false,
      now: () => new Date(timestamp),
    });
    const health = await app.inject({ url: "/api/health" });
    assert.equal(health.statusCode, 200, health.body);
    const headers = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4311",
      "x-mtg-tool-write-token": health.json().writeToken as string,
    };
    const request = async (status: number, input: InjectOptions) => {
      const response = await app!.inject({ ...input, headers });
      assert.equal(response.statusCode, status, `${input.url}: ${response.body}`);
      assert.equal(response.headers["cache-control"], "no-store");
      return response.json();
    };
    const importPreview = await request(200, {
      method: "POST",
      url: "/api/collection/named/import/preview",
      payload: { csv: fixture.csvA, destination: { kind: "existing", collectionId: fixture.ids.idA } },
    });
    await request(200, {
      method: "POST",
      url: "/api/collection/named/import/apply",
      payload: {
        csv: fixture.csvA,
        destination: importPreview.destination,
        contentSha256: importPreview.preview.contentSha256,
        sourceContentSha256: importPreview.preview.sourceContentSha256,
        destinationReviewFingerprint: importPreview.destinationReviewFingerprint,
        expectedActiveSnapshotId: importPreview.expectedActiveSnapshotId,
        expectedCatalogReview: importPreview.expectedCatalogReview,
      },
    });
    const sourceId = fixture.ids.idA;
    const destination = namedCollectionCreateResponseSchema.parse(
      await request(200, {
        method: "POST",
        url: "/api/collection/named/collections",
        payload: { displayName: "Destination", accentColor: "#03A9F4" },
      }),
    );
    const destinationId = destination.collectionId;
    const preview = (status: number, source: string, target: string) =>
      request(status, { url: `/api/collection/named/merge/preview?sourceId=${source}&destinationId=${target}` });
    const apply = (status: number, payload: object) =>
      request(status, { method: "POST", url: "/api/collection/named/merge/apply", payload });
    const reviewed = namedCollectionMergeRequestSchema.parse(await preview(200, sourceId, destinationId));
    assert.equal(reviewed.sourceDisplayName, "Alpha");
    assert.equal(reviewed.destinationDisplayName, "Destination");
    assert.equal(reviewed.sourceLotCount, 1);
    assert.equal(reviewed.sourceCopyCount, 2);
    assert.equal(reviewed.destinationCopyCount, 0);
    assert.equal((await preview(409, sourceId, sourceId)).code, "named-collection-merge-same-binder");
    assert.equal((await preview(409, destinationId, sourceId)).code, "named-collection-merge-empty-source");
    const missing = randomUUID();
    await preview(404, sourceId, missing);
    await apply(404, { ...reviewed, destinationId: missing });
    assert.equal(
      (await apply(409, { ...reviewed, destinationId: sourceId })).code,
      "named-collection-merge-same-binder",
    );
    assert.equal(
      (
        await apply(409, {
          ...reviewed,
          sourceId: destinationId,
          destinationId: sourceId,
        })
      ).code,
      "named-collection-merge-empty-source",
    );
    assert.equal((await apply(409, { ...reviewed, sourceCopyCount: 3 })).code, "named-collection-merge-counts-stale");
    await apply(400, { ...reviewed, sourceCopyCount: "2" });

    const oldReader = await reader.acquire();
    try {
      const { expectedCatalogReview: _, ...review } = reviewed;
      const plan = prepareNamedCollectionMergeUserWrite(oldReader.connection, { ...review, timestamp });
      const otherReader = await reader.acquire();
      try {
        // Same catalog binding, different native response authority: the
        // structural postcheck must roll back a merge sealed to the other lease.
        await assert.rejects(writer.apply(otherReader, plan), /deleted without a frozen deletion plan/);
      } finally {
        otherReader.release();
      }
      assert.deepEqual(await preview(200, sourceId, destinationId), reviewed);
      const beforeCommitCaptures = captures;
      const committed = namedCollectionMergeResponseSchema.parse(await apply(200, reviewed));
      assert.deepEqual(committed, {
        sourceId,
        destinationId,
        destinationSnapshotId: committed.destinationSnapshotId,
        movedLots: 1,
        movedCopies: 2,
        timestamp,
      });
      assert.notEqual(committed.destinationSnapshotId, reviewed.destinationActiveSnapshotId);
      await preview(404, sourceId, destinationId);
      const overview = await request(200, { url: "/api/collection/named/collections" });
      assert(!overview.collections.some((row: { collectionId: string }) => row.collectionId === sourceId));
      const saved = overview.collections.find((row: { collectionId: string }) => row.collectionId === destinationId);
      assert.equal(saved.displayName, destination.displayName);
      assert.equal(saved.accentColor, destination.accentColor);
      assert.equal(captures, beforeCommitCaptures, "The committed merge must publish the refreshed reader authority");
      await assert.rejects(writer.apply(oldReader, plan), { status: 409 });
      await apply(409, reviewed);
    } finally {
      oldReader.release();
    }
  } finally {
    await app?.close();
    writer?.close();
    reader?.close();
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
    "publishes a guarded merge through production readers",
    async () => {
      const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => (stdout += chunk));
      child.stderr.on("data", (chunk: string) => (stderr += chunk));
      // Await the child's real exit. This native fixture takes ~90 s under gate
      // load, so a wall-clock budget measures CPU contention, not behaviour.
      // The test timeout below is only a hang guard.
      const [code] = await once(child, "close");
      expect(code, stderr || stdout).toBe(0);
    },
    180_000,
  );
}
