import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { reportPriceHistoryFootprint } from "./price-history-maintenance.js";

let connection: DatabaseConnection;

beforeEach(() => {
  connection = openDatabase(":memory:");
  migrateDatabase(connection);
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      'snapshot-1', 'fixture', 'prices', '2026-09-12T12:00:00.000Z', 'known', NULL,
      '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active'
    );
    INSERT INTO oracle_cards (
      oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
    ) VALUES ('oracle-1', 'Fixture', 'normal', '[]', 1, 'snapshot-1');
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
      collector_number, language, released_at_state, released_at_reason,
      games_json, schema_version, source_snapshot_id
    ) VALUES (
      'printing-1', 'oracle-1', 'known', NULL, 'Fixture', 'tst', '1', 'en',
      'unknown', 'not-in-source', '["paper"]', 1, 'snapshot-1'
    );
    INSERT INTO printing_finishes (printing_id, finish) VALUES ('printing-1', 'nonfoil');
    INSERT INTO inventory_lots (
      id, oracle_id, printing_id, finish, condition, quantity, source_kind,
      source_namespace, created_at
    ) VALUES (
      'lot-1', 'oracle-1', 'printing-1', 'nonfoil', 'near_mint', 1, 'manual',
      'fixture', '2026-09-12T12:02:00.000Z'
    );
    INSERT INTO price_observations (
      printing_id, finish, currency, amount_text, amount_state, amount_reason,
      provider, basis, provider_item_id, purchase_uri, availability_state,
      available, availability_reason, observed_at, source_snapshot_id
    ) VALUES
      ('printing-1', 'nonfoil', 'USD', '4.25', 'known', NULL,
       'fixture', 'daily-estimate', NULL, NULL, 'unknown', NULL, 'not-provided',
       '2026-09-12T12:00:00.000Z', 'snapshot-1'),
      ('printing-1', 'nonfoil', 'USD', NULL, 'unknown', 'not-in-source',
       'fixture', 'daily-estimate', NULL, NULL, 'unknown', NULL, 'not-provided',
       '2026-09-11T12:00:00.000Z', 'snapshot-1'),
      ('printing-1', 'nonfoil', 'USD', NULL, 'unknown', 'temporarily-withheld',
       'fixture', 'market-observation', 'provider-item-1', NULL, 'known', 0, NULL,
       '2026-09-10T12:00:00.000Z', 'snapshot-1'),
      ('printing-1', 'nonfoil', 'USD', NULL, 'unknown', 'not-recorded',
       'fixture', 'purchase-history', NULL, NULL, 'unknown', NULL, 'not-recorded',
       '2026-09-09T12:00:00.000Z', 'snapshot-1');
  `);
});

afterEach(() => connection.close());

describe("price-history maintenance report", () => {
  it("reports footprint, empty-unknown retention candidates, and non-price references without writes", () => {
    const changesBefore = connection.sqlite.prepare("SELECT total_changes() AS changes").get();
    const report = reportPriceHistoryFootprint(connection);
    const changesAfter = connection.sqlite.prepare("SELECT total_changes() AS changes").get();

    expect(changesAfter).toEqual(changesBefore);
    expect(report.byteMeasure).toBe("estimated-row-payload");
    expect(report.totals).toMatchObject({
      rows: 4,
      knownAmountRows: 1,
      evidenceOnlyRows: 2,
      emptyUnknownRows: 1,
    });
    expect(report.totals.estimatedPayloadBytes).toBeGreaterThan(0);
    expect(report.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceSnapshotId: "snapshot-1",
        sourceSnapshotStatus: "active",
        amountState: "unknown",
        currency: "USD",
        basis: "daily-estimate",
        rows: 1,
        emptyUnknownRows: 1,
      }),
      expect.objectContaining({
        basis: "market-observation",
        rows: 1,
        emptyUnknownRows: 0,
      }),
      expect.objectContaining({
        basis: "purchase-history",
        rows: 1,
        emptyUnknownRows: 0,
      }),
    ]));
    expect(report.retentionProjections).toEqual([{
      policy: "evidence-free-daily-estimate-only",
      candidateRows: 1,
      estimatedReclaimablePayloadBytes: expect.any(Number),
    }]);
    expect(report.retentionProjections[0]!.estimatedReclaimablePayloadBytes).toBeGreaterThan(0);
    expect(report.snapshotReferences).toEqual([
      expect.objectContaining({
        sourceSnapshotId: "snapshot-1",
        sourceSnapshotStatus: "active",
        nonPriceReferenceRows: 3,
        nonPriceReferenceTables: [
          { table: "oracle_cards", relationship: "direct-snapshot", rows: 1 },
          { table: "printings", relationship: "direct-snapshot", rows: 1 },
          { table: "inventory_lots", relationship: "catalog-identity", rows: 1 },
        ],
      }),
    ]);
  });
});
