import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { getPrintingImageReference } from "./printing-image-reference.js";

const temporaryDirectories: string[] = [];
let connection: DatabaseConnection;

beforeEach(() => {
  const directory = mkdtempSync(join(tmpdir(), "mtg-tool-image-ref-"));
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
      '${"a".repeat(64)}', 'image-ref-fixture-v1', 'active'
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
  `);
});

afterEach(async () => {
  connection.close();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("getPrintingImageReference", () => {
  it("returns the exact provider URI for a known printing face and size", () => {
    expect(getPrintingImageReference(connection, "20000000-0000-4000-8000-000000000001", -1, "small")).toEqual({
      state: "known",
      status: "highres_scan",
      request: {
        printingId: "20000000-0000-4000-8000-000000000001",
        faceIndex: -1,
        size: "small",
        sourceUri: "https://cards.scryfall.io/small/fixture.jpg",
      },
      sourceSnapshotId: "30000000-0000-4000-8000-000000000001",
    });
    expect(getPrintingImageReference(connection, "20000000-0000-4000-8000-000000000001", -1, "normal")).toMatchObject({
      state: "known",
      request: { sourceUri: "https://cards.scryfall.io/normal/fixture.jpg", size: "normal" },
    });
  });

  it("keeps exact printing and face identity separate", () => {
    expect(getPrintingImageReference(connection, "20000000-0000-4000-8000-000000000002", -1, "small").state).toBe(
      "unknown",
    );
    expect(getPrintingImageReference(connection, "20000000-0000-4000-8000-000000000001", 0, "small")).toMatchObject({
      state: "known",
      request: { faceIndex: 0, sourceUri: "https://cards.scryfall.io/small/front.jpg" },
    });
    expect(getPrintingImageReference(connection, "20000000-0000-4000-8000-000000000001", 1, "small")).toEqual({
      state: "missing",
      reason: "no-image-record",
    });
  });

  it("reports unknown sizes and missing records with explicit reasons", () => {
    expect(getPrintingImageReference(connection, "20000000-0000-4000-8000-000000000001", 0, "normal")).toEqual({
      state: "unknown",
      status: "lowres",
      reason: "scryfall-missing",
    });
    expect(getPrintingImageReference(connection, "20000000-0000-4000-8000-000000000002", -1, "small")).toEqual({
      state: "unknown",
      status: "missing",
      reason: "provider-placeholder",
    });
    expect(getPrintingImageReference(connection, "20000000-0000-4000-8000-000000000003", -1, "small")).toEqual({
      state: "missing",
      reason: "no-image-record",
    });
  });
});
