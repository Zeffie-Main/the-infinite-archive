import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DatabaseConnection, openDatabase } from "@mtg-tool/data";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";

const host = "127.0.0.1:4310";
const printingId = "20000000-0000-4000-8000-000000000002";
const snapshotId = "30000000-0000-4000-8000-000000000001";
const imageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const imageSha = createHash("sha256").update(imageBytes).digest("hex");
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';

const apps: FastifyInstance[] = [];
const roots: string[] = [];
const connections: DatabaseConnection[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const connection of connections.splice(0)) if (connection.sqlite.open) connection.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function seedConnection(originalArt: boolean) {
  const connection = openDatabase(":memory:");
  connections.push(connection);
  connection.sqlite.exec(`
    CREATE TABLE printing_images (
      printing_id TEXT NOT NULL,
      face_index INTEGER NOT NULL,
      image_status TEXT NOT NULL,
      source_snapshot_id TEXT NOT NULL,
      small_uri TEXT,
      small_uri_state TEXT NOT NULL,
      small_uri_reason TEXT,
      normal_uri TEXT,
      normal_uri_state TEXT NOT NULL,
      normal_uri_reason TEXT
    );
    CREATE TABLE original_art_images AS SELECT * FROM printing_images WHERE 0;
  `);
  const insertImage = connection.sqlite.prepare(`INSERT INTO printing_images
    (printing_id, face_index, image_status, source_snapshot_id, small_uri, small_uri_state, small_uri_reason,
     normal_uri, normal_uri_state, normal_uri_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertOriginal = connection.sqlite.prepare(`INSERT INTO original_art_images
    (printing_id, face_index, image_status, source_snapshot_id, small_uri, small_uri_state, small_uri_reason,
     normal_uri, normal_uri_state, normal_uri_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertImage.run(
    printingId,
    -1,
    "highres_scan",
    snapshotId,
    "https://cards.scryfall.io/small/fixture.jpg",
    "known",
    null,
    "https://cards.scryfall.io/normal/fixture.jpg",
    "known",
    null,
  );
  insertImage.run(
    printingId,
    0,
    "highres_scan",
    snapshotId,
    null,
    "unknown",
    "provider-unavailable",
    null,
    "unknown",
    "provider-unavailable",
  );
  if (originalArt) {
    insertOriginal.run(
      printingId,
      0,
      "highres_scan",
      snapshotId,
      "https://cards.scryfall.io/small/original.jpg",
      "known",
      null,
      "https://cards.scryfall.io/normal/original.jpg",
      "known",
      null,
    );
    insertOriginal.run(
      printingId,
      1,
      "highres_scan",
      snapshotId,
      "https://cards.scryfall.io/small/historical.jpg",
      "known",
      null,
      "https://cards.scryfall.io/normal/historical.jpg",
      "known",
      null,
    );
  }
  Object.defineProperty(connection, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  return connection;
}

/** Split-store leases whose connection getters count reads; the shared reader's lease has stale original art. */
function createMediaStore(staleOnAcquire?: number) {
  const records: { reads: number; released: boolean }[] = [];
  let acquisitions = 0;
  const identity = {
    storeId: "store",
    generationId: "generation",
    dependencySetId: "deps",
    activationSequence: "1",
    referenceEpoch: "1",
    gateRevision: "1",
    sourceSnapshotId: snapshotId,
    retainedGenerationIds: ["generation"],
  };
  const store = {
    async acquire() {
      acquisitions++;
      const connection = seedConnection(acquisitions !== staleOnAcquire);
      const record = { reads: 0, released: false };
      records.push(record);
      let released = false;
      return {
        ...identity,
        get connection() {
          record.reads++;
          return connection;
        },
        release() {
          if (released) return;
          released = true;
          record.released = true;
          connection.close();
        },
      };
    },
  };
  return { store, records };
}

async function makeApp(store: Awaited<ReturnType<typeof createMediaStore>>["store"]) {
  const root = await mkdtemp(join(tmpdir(), "mtg-api-media-shared-"));
  roots.push(root);
  const app = await buildApp({
    serveWeb: false,
    catalogReadStore: store,
    imageCacheDirectory: join(root, "images"),
    imageFetcher: (async (input: string | URL | Request) =>
      String(input).includes(".svg")
        ? new Response(svg, { headers: { "content-type": "image/svg+xml" } })
        : new Response(imageBytes, { headers: { "content-type": "image/jpeg" } })) as typeof fetch,
  });
  apps.push(app);
  return app;
}

describe("media routes use the shared catalog reader (#1768)", () => {
  it("serves a known picture with zero reads of the request lease connection and unchanged cache headers", async () => {
    const tracked = createMediaStore(2);
    const app = await makeApp(tracked.store);

    const first = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/-1/normal`,
      headers: { host },
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.headers).toMatchObject({
      "cache-control": "private, no-cache",
      etag: `"${imageSha}"`,
      "x-mtg-tool-image-sha256": imageSha,
      "x-mtg-tool-image-cache": "stored",
      "x-mtg-tool-image-provider-status": "highres_scan",
    });
    const firstLease = tracked.records.find((record) => record.released);
    expect(firstLease?.reads).toBe(0);
    // The shared reader reads its own long-lived lease once when built.
    const retained = tracked.records.filter((record) => !record.released);
    expect(retained).toHaveLength(1);
    expect(retained[0]?.reads).toBe(1);
    const readsAfterWarm = tracked.records.reduce((total, record) => total + record.reads, 0);

    const second = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/-1/normal`,
      headers: { host, "if-none-match": `W/"${imageSha}", "other"` },
    });
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe("");
    expect(second.headers).toMatchObject({ "cache-control": "private, no-cache", etag: `"${imageSha}"` });
    const secondLease = tracked.records.filter((record) => record.released).at(-1);
    expect(secondLease?.reads).toBe(0);
    expect(tracked.records.reduce((total, record) => total + record.reads, 0)).toBe(readsAfterWarm);
  });

  it("answers missing and unknown shared pictures from the lease connection, including its current original art", async () => {
    const tracked = createMediaStore(2);
    const app = await makeApp(tracked.store);

    // Shared reader reports unknown; the request lease has the current original art mapping.
    const unknown = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/0/normal`,
      headers: { host },
    });
    expect(unknown.statusCode, unknown.body).toBe(200);
    expect(unknown.headers["x-mtg-tool-image-source"]).toContain("original.jpg");
    expect(tracked.records.filter((record) => record.released).at(-1)?.reads).toBe(1);

    // Shared reader reports missing; the request lease still finds a verified historical face.
    const missing = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/1/normal`,
      headers: { host },
    });
    expect(missing.statusCode, missing.body).toBe(200);
    expect(missing.headers["x-mtg-tool-image-source"]).toContain("historical.jpg");
    expect(tracked.records.filter((record) => record.released).at(-1)?.reads).toBe(1);

    const absent = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/2/normal`,
      headers: { host },
    });
    expect(absent.statusCode).toBe(404);
    expect(absent.json()).toEqual({
      state: "missing",
      reason: "This exact printing face has no provider image record.",
    });
    expect(absent.headers["cache-control"]).toBe("no-store");
    expect(tracked.records.filter((record) => record.released).at(-1)?.reads).toBe(1);
  });

  it("serves a young cached set symbol without reading the lease connection", async () => {
    const tracked = createMediaStore();
    const app = await makeApp(tracked.store);

    const stored = await app.inject({ method: "GET", url: "/api/set-symbols/tst", headers: { host } });
    expect(stored.statusCode, stored.body).toBe(200);
    expect(stored.headers["x-mtg-tool-image-cache"]).toBe("stored");
    expect(stored.headers["cache-control"]).toBe("no-store");
    expect(tracked.records.filter((record) => record.released).at(-1)?.reads).toBe(0);

    const hit = await app.inject({ method: "GET", url: "/api/set-symbols/tst", headers: { host } });
    expect(hit.statusCode, hit.body).toBe(200);
    expect(hit.headers["x-mtg-tool-image-cache"]).toBe("hit");
    expect(hit.headers["cache-control"]).toBe("no-store");
    expect(tracked.records.filter((record) => record.released).at(-1)?.reads).toBe(0);
    expect(tracked.records.every((record) => record.reads === 0)).toBe(true);
  });

  it("returns 400 for bad image parameters with zero reads of the lease connection", async () => {
    const tracked = createMediaStore();
    const app = await makeApp(tracked.store);
    for (const url of [
      "/api/images/not-a-uuid/0/normal",
      `/api/images/${printingId}/21/normal`,
      `/api/images/${printingId}/-1/huge`,
    ]) {
      const before = tracked.records.length;
      const response = await app.inject({ method: "GET", url, headers: { host } });
      expect(response.statusCode, response.body).toBe(400);
      expect(response.headers["cache-control"]).toBe("no-store");
      const requestLease = tracked.records.slice(before).find((record) => record.released);
      expect(requestLease?.reads).toBe(0);
    }
    expect(tracked.records.every((record) => record.reads === 0)).toBe(true);
  });
});
