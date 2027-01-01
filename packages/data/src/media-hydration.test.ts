import { mkdtempSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogReadView } from "./catalog-read-view.js";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { PrintingImageCache } from "./image-cache.js";
import {
  buildCollectionImageTargets,
  buildPrintingImageTargets,
  estimatePictures,
  hydrateCollectionImages,
  hydrateImageTargets,
  removePictures,
  type CollectionImageTargets,
} from "./media-hydration.js";
import { migrateDatabase } from "./migrations.js";
import { getPrintingImageReference } from "./printing-image-reference.js";

const temporaryDirectories: string[] = [];
let connection: DatabaseConnection;

beforeEach(() => {
  const directory = mkdtempSync(join(tmpdir(), "mtg-tool-media-hydration-"));
  temporaryDirectories.push(directory);
  connection = openDatabase(join(directory, "main.sqlite"));
  migrateDatabase(connection);
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      '30000000-0000-4000-8000-000000000001', 'scryfall', 'all_cards',
      '2026-09-12T12:00:00.000Z', 'known', NULL, '2026-09-12T12:01:00.000Z',
      '${"a".repeat(64)}', 'media-hydration-fixture-v1', 'active'
    );
    INSERT INTO oracle_cards (
      oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
    ) VALUES (
      '10000000-0000-4000-8000-000000000001', 'Fixture Card', 'normal', '[]', 1,
      '30000000-0000-4000-8000-000000000001'
    );
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
      set_name, collector_number, language, released_at, released_at_state, released_at_reason,
      games_json, schema_version, source_snapshot_id
    ) VALUES
      (
        '20000000-0000-4000-8000-000000000001', NULL, 'unknown', 'fixture', 'Complete Card',
        'tst', 'Test Set', '001', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1,
        '30000000-0000-4000-8000-000000000001'
      ),
      (
        '20000000-0000-4000-8000-000000000002', NULL, 'unknown', 'fixture', 'Unknown Image Card',
        'tst', 'Test Set', '002', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1,
        '30000000-0000-4000-8000-000000000001'
      );
    INSERT INTO printing_images (
      printing_id, face_index, image_status, small_uri, small_uri_state,
      small_uri_reason, normal_uri, normal_uri_state, normal_uri_reason,
      source_snapshot_id
    ) VALUES
      (
        '20000000-0000-4000-8000-000000000001', -1, 'highres_scan',
        'https://cards.scryfall.io/small/fixture.jpg', 'known', NULL,
        'https://cards.scryfall.io/normal/fixture.jpg', 'known', NULL,
        '30000000-0000-4000-8000-000000000001'
      ),
      (
        '20000000-0000-4000-8000-000000000001', 0, 'lowres',
        'https://cards.scryfall.io/small/front.jpg', 'known', NULL,
        NULL, 'unknown', 'scryfall-missing',
        '30000000-0000-4000-8000-000000000001'
      ),
      (
        '20000000-0000-4000-8000-000000000002', -1, 'missing',
        NULL, 'unknown', 'provider-placeholder',
        NULL, 'unknown', 'provider-placeholder',
        '30000000-0000-4000-8000-000000000001'
      );
    INSERT INTO collection_sources (namespace, source_kind, created_at, updated_at)
    VALUES ('primary-collection', 'manual', '2026-09-17T10:00:00.000Z', '2026-09-17T10:00:00.000Z');
    INSERT INTO collection_snapshots (id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at)
    VALUES ('50000000-0000-4000-8000-000000000001', 'primary-collection', NULL, NULL, 'manual-edit', '2026-09-17T10:00:00.000Z');
    INSERT INTO collection_source_heads (source_namespace, active_snapshot_id)
    VALUES ('primary-collection', '50000000-0000-4000-8000-000000000001');
    INSERT INTO inventory_lots (
      id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal, created_at
    ) VALUES
      (
        '60000000-0000-4000-8000-000000000001', NULL, '20000000-0000-4000-8000-000000000001',
        NULL, 'near-mint', NULL, 2, 'manual', 'primary-collection', NULL, NULL,
        '2026-09-17T10:00:00.000Z'
      ),
      (
        '60000000-0000-4000-8000-000000000002', NULL, '20000000-0000-4000-8000-000000000001',
        NULL, 'near-mint', NULL, 1, 'manual', 'primary-collection', NULL, NULL,
        '2026-09-17T10:00:00.000Z'
      ),
      (
        '60000000-0000-4000-8000-000000000003', NULL, '20000000-0000-4000-8000-000000000002',
        NULL, 'near-mint', NULL, 1, 'manual', 'primary-collection', NULL, NULL,
        '2026-09-17T10:00:00.000Z'
      ),
      (
        '60000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001', NULL,
        NULL, 'near-mint', NULL, 1, 'manual', 'primary-collection', NULL, NULL,
        '2026-09-17T10:00:00.000Z'
      );
    INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES
      ('50000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001'),
      ('50000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000002'),
      ('50000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000003'),
      ('50000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000004');
  `);
});

afterEach(async () => {
  connection.close();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);

async function makeCache(fetcher: typeof fetch): Promise<PrintingImageCache> {
  const root = await mkdtemp(join(tmpdir(), "mtg-media-hydration-cache-"));
  temporaryDirectories.push(root);
  return new PrintingImageCache(root, fetcher);
}

describe("buildCollectionImageTargets", () => {
  it("builds unique exact printing/face/size targets from active collection lots", () => {
    const built = buildCollectionImageTargets(connection, "primary-collection");
    expect(built.printings).toBe(2);
    expect(built.unresolvedLots).toBe(1);
    expect(built.targets).toEqual([
      expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000001", faceIndex: -1, size: "small" }),
      expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000001", faceIndex: -1, size: "normal" }),
      expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000001", faceIndex: 0, size: "small" }),
    ]);
    expect(built.missing).toEqual([
      { printingId: "20000000-0000-4000-8000-000000000001", faceIndex: 0, size: "normal", reason: "scryfall-missing" },
      {
        printingId: "20000000-0000-4000-8000-000000000002",
        faceIndex: -1,
        size: "small",
        reason: "provider-placeholder",
      },
      {
        printingId: "20000000-0000-4000-8000-000000000002",
        faceIndex: -1,
        size: "normal",
        reason: "provider-placeholder",
      },
    ]);
    // Two lots share one printing; the cohort must not duplicate their image targets.
    expect(new Set(built.targets.map((target) => `${target.printingId}/${target.faceIndex}/${target.size}`)).size).toBe(
      built.targets.length,
    );
    expect(buildCollectionImageTargets(connection, "other-namespace")).toMatchObject({
      targets: [],
      missing: [],
      unresolvedLots: 0,
      printings: 0,
    });
  });
});

describe("buildPrintingImageTargets", () => {
  it("keeps sorted unique face/size order, absent records and one reused face read per printing", () => {
    const first = "20000000-0000-4000-8000-000000000001";
    const second = "20000000-0000-4000-8000-000000000002";
    const absent = "20000000-0000-4000-8000-000000000003";
    const snapshot = "30000000-0000-4000-8000-000000000001";
    const prepare = connection.sqlite.prepare.bind(connection.sqlite);
    const prepared: string[] = [];
    let faceReads = 0;
    const spy = vi.spyOn(connection.sqlite, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes("FROM printing_images")) {
        prepared.push(sql);
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...args) => {
          faceReads++;
          return all(...args);
        });
      }
      return statement;
    });
    try {
      expect(buildPrintingImageTargets(connection, [second, first, second, absent], 7)).toEqual({
        printings: 3,
        unresolvedLots: 7,
        targets: [
          {
            printingId: first,
            faceIndex: -1,
            size: "small",
            sourceUri: "https://cards.scryfall.io/small/fixture.jpg",
            providerStatus: "highres_scan",
            sourceSnapshotId: snapshot,
          },
          {
            printingId: first,
            faceIndex: -1,
            size: "normal",
            sourceUri: "https://cards.scryfall.io/normal/fixture.jpg",
            providerStatus: "highres_scan",
            sourceSnapshotId: snapshot,
          },
          {
            printingId: first,
            faceIndex: 0,
            size: "small",
            sourceUri: "https://cards.scryfall.io/small/front.jpg",
            providerStatus: "lowres",
            sourceSnapshotId: snapshot,
          },
        ],
        missing: [
          { printingId: first, faceIndex: 0, size: "normal", reason: "scryfall-missing" },
          { printingId: second, faceIndex: -1, size: "small", reason: "provider-placeholder" },
          { printingId: second, faceIndex: -1, size: "normal", reason: "provider-placeholder" },
          { printingId: absent, faceIndex: -1, size: "small", reason: "no-image-record" },
          { printingId: absent, faceIndex: -1, size: "normal", reason: "no-image-record" },
        ],
      });
      expect(prepared).toHaveLength(1);
      expect(faceReads).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it("falls back independently per missing size with at most one original read per face in split view", async () => {
    const one = "20000000-0000-4000-8000-000000000001";
    const two = "20000000-0000-4000-8000-000000000002";
    const absent = "20000000-0000-4000-8000-000000000003";
    const snapshot = "30000000-0000-4000-8000-000000000001";
    const legacySnapshot = "30000000-0000-4000-8000-000000000002";
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-media-hydration-split-"));
    temporaryDirectories.push(directory);
    connection.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '${legacySnapshot}', 'scryfall', 'all_cards',
        '2026-09-11T12:00:00.000Z', 'known', NULL, '2026-09-11T12:01:00.000Z',
        '${"b".repeat(64)}', 'media-hydration-fixture-v1', 'superseded'
      );
    `);
    const legacyPath = join(directory, "legacy.sqlite");
    await connection.sqlite.backup(legacyPath);
    const legacy = openDatabase(legacyPath);
    try {
      legacy.sqlite
        .prepare(`
          UPDATE printing_images
          SET image_status = ?, small_uri = ?, small_uri_state = 'known', small_uri_reason = NULL,
              normal_uri = ?, normal_uri_state = 'known', normal_uri_reason = NULL, source_snapshot_id = ?
          WHERE printing_id = ? AND face_index = -1
        `)
        .run(
          "highres_scan",
          "https://cards.scryfall.io/small/legacy-front.jpg",
          "https://cards.scryfall.io/normal/legacy-front.jpg",
          legacySnapshot,
          one,
        );
      legacy.sqlite
        .prepare(`
          UPDATE printing_images
          SET image_status = ?, small_uri = ?, small_uri_state = 'known', small_uri_reason = NULL,
              normal_uri = NULL, normal_uri_state = 'unknown', normal_uri_reason = 'scryfall-missing',
              source_snapshot_id = ?
          WHERE printing_id = ? AND face_index = 0
        `)
        .run("lowres", "https://cards.scryfall.io/small/legacy-face0.jpg", legacySnapshot, one);
      legacy.sqlite
        .prepare(`
          UPDATE printing_images
          SET image_status = ?, small_uri = ?, small_uri_state = 'known', small_uri_reason = NULL,
              normal_uri = ?, normal_uri_state = 'known', normal_uri_reason = NULL, source_snapshot_id = ?
          WHERE printing_id = ? AND face_index = -1
        `)
        .run(
          "highres_scan",
          "https://cards.scryfall.io/small/legacy-two.jpg",
          "https://cards.scryfall.io/normal/legacy-two.jpg",
          legacySnapshot,
          two,
        );
    } finally {
      legacy.close();
    }
    connection.sqlite
      .prepare(`
        UPDATE printing_images
        SET image_status = 'lowres', small_uri = ?, small_uri_state = 'known', small_uri_reason = NULL,
            normal_uri = NULL, normal_uri_state = 'unknown', normal_uri_reason = 'current-missing',
            source_snapshot_id = ?
        WHERE printing_id = ? AND face_index = -1
      `)
      .run("https://cards.scryfall.io/small/current-front.jpg", snapshot, one);
    connection.sqlite
      .prepare(`
        UPDATE printing_images
        SET image_status = 'highres_scan', small_uri = ?, small_uri_state = 'known', small_uri_reason = NULL,
            normal_uri = NULL, normal_uri_state = 'unknown', normal_uri_reason = 'current-face0-missing',
            source_snapshot_id = ?
        WHERE printing_id = ? AND face_index = 0
      `)
      .run("https://cards.scryfall.io/small/current-face0.jpg", snapshot, one);
    connection.sqlite
      .prepare(`
        INSERT INTO printing_images (
          printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
          normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
        ) VALUES (?, 1, 'highres_scan', ?, 'known', NULL, ?, 'known', NULL, ?)
      `)
      .run(
        one,
        "https://cards.scryfall.io/small/current-face1.jpg",
        "https://cards.scryfall.io/normal/current-face1.jpg",
        snapshot,
      );
    connection.sqlite.prepare("DELETE FROM printing_images WHERE printing_id = ?").run(two);
    const currentPath = join(directory, "current.sqlite");
    await connection.sqlite.backup(currentPath);
    const main = openDatabase(currentPath, { readonly: true });
    const view = createCatalogReadView(
      main.sqlite,
      [
        { generationId: "current", path: currentPath },
        { generationId: "legacy", path: legacyPath },
      ],
      snapshot,
      [
        { generationId: "legacy", printingId: one, faceIndex: -1 },
        { generationId: "legacy", printingId: one, faceIndex: 0 },
        { generationId: "legacy", printingId: two, faceIndex: -1 },
      ],
    );
    try {
      const prepare = view.sqlite.prepare.bind(view.sqlite);
      const prepared: string[] = [];
      const reads = { faces: 0, original: 0 };
      const spy = vi.spyOn(view.sqlite, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        if (sql.includes("FROM printing_images")) {
          prepared.push("faces");
          const all = statement.all.bind(statement);
          vi.spyOn(statement, "all").mockImplementation((...args) => {
            reads.faces++;
            return all(...args);
          });
        } else if (sql.includes("FROM original_art_images")) {
          prepared.push("original");
          const get = statement.get.bind(statement);
          vi.spyOn(statement, "get").mockImplementation((...args) => {
            reads.original++;
            return get(...args);
          });
        }
        return statement;
      });
      let built: ReturnType<typeof buildPrintingImageTargets>;
      try {
        built = buildPrintingImageTargets(view, [two, one, two, absent], 0);
      } finally {
        spy.mockRestore();
      }
      expect(built).toEqual({
        printings: 3,
        unresolvedLots: 0,
        targets: [
          {
            printingId: one,
            faceIndex: -1,
            size: "small",
            sourceUri: "https://cards.scryfall.io/small/current-front.jpg",
            providerStatus: "lowres",
            sourceSnapshotId: snapshot,
          },
          {
            printingId: one,
            faceIndex: -1,
            size: "normal",
            sourceUri: "https://cards.scryfall.io/normal/legacy-front.jpg",
            providerStatus: "highres_scan",
            sourceSnapshotId: legacySnapshot,
          },
          {
            printingId: one,
            faceIndex: 0,
            size: "small",
            sourceUri: "https://cards.scryfall.io/small/current-face0.jpg",
            providerStatus: "highres_scan",
            sourceSnapshotId: snapshot,
          },
          {
            printingId: one,
            faceIndex: 1,
            size: "small",
            sourceUri: "https://cards.scryfall.io/small/current-face1.jpg",
            providerStatus: "highres_scan",
            sourceSnapshotId: snapshot,
          },
          {
            printingId: one,
            faceIndex: 1,
            size: "normal",
            sourceUri: "https://cards.scryfall.io/normal/current-face1.jpg",
            providerStatus: "highres_scan",
            sourceSnapshotId: snapshot,
          },
          {
            printingId: two,
            faceIndex: -1,
            size: "small",
            sourceUri: "https://cards.scryfall.io/small/legacy-two.jpg",
            providerStatus: "highres_scan",
            sourceSnapshotId: legacySnapshot,
          },
          {
            printingId: two,
            faceIndex: -1,
            size: "normal",
            sourceUri: "https://cards.scryfall.io/normal/legacy-two.jpg",
            providerStatus: "highres_scan",
            sourceSnapshotId: legacySnapshot,
          },
        ],
        missing: [
          { printingId: one, faceIndex: 0, size: "normal", reason: "scryfall-missing" },
          { printingId: absent, faceIndex: -1, size: "small", reason: "no-image-record" },
          { printingId: absent, faceIndex: -1, size: "normal", reason: "no-image-record" },
        ],
      });
      expect(prepared).toEqual(["faces", "original"]);
      expect(reads).toEqual({ faces: 3, original: 4 });
      expect(getPrintingImageReference(view, one, -1, "small")).toMatchObject({
        state: "known",
        status: "lowres",
        sourceSnapshotId: snapshot,
        request: { sourceUri: "https://cards.scryfall.io/small/current-front.jpg" },
      });
      expect(getPrintingImageReference(view, one, -1, "normal")).toMatchObject({
        state: "known",
        status: "highres_scan",
        sourceSnapshotId: legacySnapshot,
        request: { sourceUri: "https://cards.scryfall.io/normal/legacy-front.jpg" },
      });
    } finally {
      view.close();
    }
  });
});

describe("hydrateCollectionImages", () => {
  it("stores fresh images once, reuses verified hits, and records retryable failures", async () => {
    let fetchCount = 0;
    const fetcher = vi.fn(async (uri: string) => {
      fetchCount++;
      if (String(uri).includes("normal/fixture.jpg")) throw new Error("Fixture provider unavailable");
      return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    });
    const cache = await makeCache(fetcher as typeof fetch);

    const first = await hydrateCollectionImages(connection, "primary-collection", cache);
    expect(first).toMatchObject({
      cancelled: false,
      summary: {
        targets: 3,
        missing: 3,
        unresolvedLots: 1,
        printings: 2,
        alreadyCached: 0,
        stored: 2,
        failed: 1,
        bytesStored: PNG.length * 2,
        cohortBytes: PNG.length * 2,
      },
    });
    expect(first.failures).toEqual([
      expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000001", faceIndex: -1, size: "normal" }),
    ]);
    expect(fetchCount).toBe(3);

    const second = await hydrateCollectionImages(connection, "primary-collection", cache);
    expect(second).toMatchObject({
      cancelled: false,
      summary: { targets: 3, alreadyCached: 2, stored: 0, failed: 1, bytesStored: 0, cohortBytes: PNG.length * 2 },
    });
    expect(fetchCount).toBe(4);

    const reference = await cache.read({
      printingId: "20000000-0000-4000-8000-000000000001",
      faceIndex: -1,
      size: "small",
      sourceUri: "https://cards.scryfall.io/small/fixture.jpg",
    });
    expect(reference?.bytes).toEqual(PNG);
  });

  it("bounds concurrency and reports progress", async () => {
    let active = 0;
    let peak = 0;
    const fetcher = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    });
    const cache = await makeCache(fetcher as typeof fetch);
    const built: CollectionImageTargets = {
      printings: 1,
      unresolvedLots: 0,
      missing: [],
      targets: Array.from({ length: 10 }, (_, index) => ({
        printingId: "20000000-0000-4000-8000-000000000001",
        faceIndex: -1,
        size: "small" as const,
        sourceUri: `https://cards.scryfall.io/small/fixture-${index}.jpg`,
        providerStatus: "highres_scan" as const,
        sourceSnapshotId: "30000000-0000-4000-8000-000000000001",
      })),
    };
    const progress: Array<{ completed: number; total: number }> = [];
    const outcome = await hydrateImageTargets(cache, built, {
      concurrency: 3,
      onProgress: (next) => progress.push(next),
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(outcome.summary).toMatchObject({ targets: 10, stored: 10, failed: 0 });
    expect(progress.at(-1)).toEqual({ completed: 10, total: 10 });
  });

  it("cancels a running job and preserves truthful partial counts", async () => {
    let fetcher: ReturnType<typeof vi.fn>;
    const started = new Promise<void>((resolve) => {
      fetcher = vi.fn(async (_uri: unknown, init?: RequestInit) => {
        resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error(init.signal?.reason ?? "aborted")), {
            once: true,
          });
        });
      });
    });
    const cache = await makeCache(fetcher as unknown as typeof fetch);
    const controller = new AbortController();
    const run = hydrateCollectionImages(connection, "primary-collection", cache, { signal: controller.signal });
    await started;
    controller.abort();
    const outcome = await run;
    expect(outcome.cancelled).toBe(true);
    expect(outcome.summary.stored + outcome.summary.alreadyCached + outcome.summary.failed).toBeLessThan(
      outcome.summary.targets,
    );
    expect(outcome.summary.failed).toBe(0);
  });
});

describe("offline picture estimates", () => {
  it("counts both sizes of each numbered face independently of a single front", async () => {
    connection.sqlite.exec(`
      DELETE FROM printing_images WHERE face_index = 0;
      INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state, normal_uri, normal_uri_state, source_snapshot_id)
        SELECT printing_id, face, 'highres_scan', 'https://cards.scryfall.io/small/' || face || '.jpg', 'known',
          'https://cards.scryfall.io/normal/' || face || '.jpg', 'known', source_snapshot_id
        FROM printings CROSS JOIN (SELECT 0 AS face UNION ALL SELECT 1)
        WHERE collector_number = '002';
      DELETE FROM printing_images WHERE printing_id = '20000000-0000-4000-8000-000000000002' AND face_index = -1;
    `);
    const built = buildCollectionImageTargets(connection, "primary-collection");
    expect(built.targets.map((target) => target.faceIndex)).toEqual([-1, -1, 0, 0, 1, 1]);
    const cache = await makeCache(async () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    await hydrateImageTargets(cache, { ...built, targets: built.targets.slice(0, 4) });
    expect(await estimatePictures(cache, built)).toEqual({ missing: 2, estimatedBytes: 2 * PNG.length });
  });

  it("counts each available size and face, then resumes only the remainder after a stop", async () => {
    const fetcher = vi.fn(async () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    const cache = await makeCache(fetcher as typeof fetch);
    const built = buildCollectionImageTargets(connection, "primary-collection");
    expect(await estimatePictures(cache, built)).toEqual({ missing: 3 });
    expect(fetcher).not.toHaveBeenCalled();
    const controller = new AbortController();
    const partial = await hydrateImageTargets(cache, built, {
      concurrency: 1,
      signal: controller.signal,
      onProgress: ({ completed }) => {
        if (completed === 1) controller.abort();
      },
    });
    expect(partial).toMatchObject({ cancelled: true, summary: { stored: 1 } });
    expect(await estimatePictures(cache, built)).toEqual({ missing: 2, estimatedBytes: PNG.length * 2 });
    expect(await estimatePictures(cache, { ...built, targets: built.targets.slice(1) })).toEqual({
      missing: 2,
      estimatedBytes: PNG.length * 2,
    });
    expect(await hydrateImageTargets(cache, built)).toMatchObject({ summary: { stored: 2, alreadyCached: 1 } });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await estimatePictures(cache, built)).toMatchObject({ missing: 0 });
  });

  it("stops on a full disk and keeps the first saved picture usable", async () => {
    const cache = await makeCache(async () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    const built = buildCollectionImageTargets(connection, "primary-collection");
    await hydrateImageTargets(cache, { ...built, targets: built.targets.slice(0, 1) });
    vi.spyOn(cache, "fetchAndStore").mockRejectedValue(Object.assign(new Error("write"), { code: "ENOSPC" }));
    await expect(hydrateImageTargets(cache, built, { concurrency: 1 })).rejects.toThrow("not enough disk space");
    expect(cache.fetchAndStore).toHaveBeenCalledTimes(1);
    expect(await estimatePictures(cache, built)).toMatchObject({ missing: 2 });
  });
});

describe("offline picture removal", () => {
  const printing1 = "20000000-0000-4000-8000-000000000001";

  it("deletes the image and manifest and returns the saved bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-media-hydration-remove-"));
    temporaryDirectories.push(root);
    const cache = new PrintingImageCache(
      root,
      async () => new Response(PNG, { headers: { "content-type": "image/png" } }),
    );
    const built = buildCollectionImageTargets(connection, "primary-collection");
    await hydrateImageTargets(cache, built);
    const files = (await readdir(root, { recursive: true })).filter(
      (name) => name.endsWith(".img") || name.endsWith(".json"),
    );
    expect(files).toHaveLength(6);
    expect(await removePictures(cache, built, new Set())).toEqual({ removed: 3, bytes: PNG.length * 3, kept: 0 });
    expect(
      (await readdir(root, { recursive: true })).filter((name) => name.endsWith(".img") || name.endsWith(".json")),
    ).toEqual([]);
    for (const target of built.targets) expect(await cache.has(target)).toBe(false);
  });

  it("keeps a used printing and counts only pictures that are really saved", async () => {
    const cache = await makeCache(async () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    const built = buildCollectionImageTargets(connection, "primary-collection");
    await hydrateImageTargets(cache, built);
    expect(await removePictures(cache, built, new Set([printing1]))).toEqual({
      removed: 0,
      bytes: 0,
      kept: built.targets.length,
    });
    for (const target of built.targets) expect(await cache.has(target)).toBe(true);
  });

  it("counts a target that is not saved as nothing, removed or kept", async () => {
    const cache = await makeCache(async () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    const built = buildCollectionImageTargets(connection, "primary-collection");
    await hydrateImageTargets(cache, { ...built, targets: built.targets.slice(0, 1) });
    expect(await removePictures(cache, built, new Set([printing1]))).toEqual({ removed: 0, bytes: 0, kept: 1 });
    expect(await removePictures(cache, built, new Set())).toEqual({ removed: 1, bytes: PNG.length, kept: 0 });
  });

  it("keeps the neighbour picture of the other size in the same printing folder", async () => {
    const cache = await makeCache(async () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    const built = buildCollectionImageTargets(connection, "primary-collection");
    await hydrateImageTargets(cache, built);
    const small = built.targets.filter((target) => target.size === "small");
    const normal = built.targets.filter((target) => target.size === "normal");
    expect(await removePictures(cache, { ...built, targets: small }, new Set())).toEqual({
      removed: small.length,
      bytes: PNG.length * small.length,
      kept: 0,
    });
    for (const target of small) expect(await cache.has(target)).toBe(false);
    for (const target of normal) expect(await cache.has(target)).toBe(true);
  });
});
