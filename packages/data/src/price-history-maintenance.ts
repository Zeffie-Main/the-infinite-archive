import type { DatabaseConnection } from "./database.js";
import { isCatalogReadView } from "./catalog-read-view.js";

export interface PriceHistoryFootprintGroup {
  sourceSnapshotId: string | null;
  sourceSnapshotStatus: string | null;
  amountState: string;
  currency: string | null;
  basis: string;
  rows: number;
  estimatedPayloadBytes: number;
  emptyUnknownRows: number;
  emptyUnknownEstimatedPayloadBytes: number;
}

export interface PriceHistorySnapshotReference {
  sourceSnapshotId: string;
  sourceSnapshotStatus: string;
  nonPriceReferenceRows: number;
  nonPriceReferenceTables: Array<{
    table: string;
    relationship: "direct-snapshot" | "catalog-identity";
    rows: number;
  }>;
}

export interface PriceHistoryFootprintReport {
  retainedHistory?: {
    physicalRows: number;
    duplicateRows: number;
    components: Array<{ generationId: string; rows: number }>;
    identity: "all-observation-evidence-fields";
  };
  byteMeasure: "estimated-row-payload";
  totals: {
    rows: number;
    estimatedPayloadBytes: number;
    knownAmountRows: number;
    evidenceOnlyRows: number;
    emptyUnknownRows: number;
  };
  groups: PriceHistoryFootprintGroup[];
  snapshotReferences: PriceHistorySnapshotReference[];
  retentionProjections: Array<{
    policy: "evidence-free-daily-estimate-only";
    candidateRows: number;
    estimatedReclaimablePayloadBytes: number;
  }>;
}

interface FootprintRow {
  source_snapshot_id: string | null;
  source_snapshot_status: string | null;
  amount_state: string;
  currency: string | null;
  basis: string;
  rows: number;
  estimated_payload_bytes: number;
  empty_unknown_rows: number;
  empty_unknown_estimated_payload_bytes: number;
}

interface SnapshotRow {
  id: string;
  status: string;
}

const NON_PRICE_SNAPSHOT_REFERENCES = [
  ["commander_catalog_fact_snapshots", "direct-snapshot", "source_snapshot_id"],
  ["commander_catalog_facts", "direct-snapshot", "source_snapshot_id"],
  ["commander_rules_profiles", "direct-snapshot", "catalog_source_snapshot_id"],
  ["oracle_cards", "direct-snapshot", "source_snapshot_id"],
  ["oracle_name_aliases", "direct-snapshot", "source_snapshot_id"],
  ["printings", "direct-snapshot", "source_snapshot_id"],
  ["printing_name_aliases", "direct-snapshot", "source_snapshot_id"],
  ["card_relations", "direct-snapshot", "source_snapshot_id"],
  ["printing_images", "direct-snapshot", "source_snapshot_id"],
  ["printing_face_facts", "direct-snapshot", "source_snapshot_id"],
] as const;

const USER_CATALOG_IDENTITY_REFERENCES = [
  ["import_rows", "resolved_printing_id", "resolved_oracle_id"],
  ["inventory_lots", "printing_id", "oracle_id"],
  ["deck_entries", "printing_id", "oracle_id"],
] as const;

// This estimates the bytes in row values only. It deliberately does not claim
// SQLite page, record-header, free-list, or index bytes, so a later dry run can
// present the physical-file implications separately before any destructive work.
const ESTIMATED_PAYLOAD_BYTES_SQL = `
  8
  + length(CAST(printing_id AS BLOB))
  + length(CAST(finish AS BLOB))
  + coalesce(length(CAST(condition AS BLOB)), 0)
  + coalesce(length(CAST(currency AS BLOB)), 0)
  + coalesce(length(CAST(amount_text AS BLOB)), 0)
  + length(CAST(amount_state AS BLOB))
  + coalesce(length(CAST(amount_reason AS BLOB)), 0)
  + length(CAST(provider AS BLOB))
  + length(CAST(basis AS BLOB))
  + coalesce(length(CAST(provider_item_id AS BLOB)), 0)
  + coalesce(length(CAST(purchase_uri AS BLOB)), 0)
  + length(CAST(availability_state AS BLOB))
  + CASE WHEN available IS NULL THEN 0 ELSE 1 END
  + coalesce(length(CAST(availability_reason AS BLOB)), 0)
  + length(CAST(observed_at AS BLOB))
  + coalesce(length(CAST(source_snapshot_id AS BLOB)), 0)
`;

const EMPTY_UNKNOWN_SQL = `
  amount_state = 'unknown'
  AND availability_state = 'unknown'
  AND (provider_item_id IS NULL OR trim(provider_item_id) = '')
  AND (purchase_uri IS NULL OR trim(purchase_uri) = '')
  AND basis = 'daily-estimate'
`;

export function reportPriceHistoryFootprint(
  connection: DatabaseConnection,
): PriceHistoryFootprintReport {
  const retained = isCatalogReadView(connection);
  const priceTable = retained ? "retained_price_observations" : "price_observations";
  const catalogTable = (table: string) => retained && table !== "commander_rules_profiles" ? `retained_${table}` : table;
  const rows = connection.sqlite.prepare(`
    WITH measured AS (
      SELECT price.*, (${ESTIMATED_PAYLOAD_BYTES_SQL}) AS estimated_payload_bytes,
        CASE WHEN ${EMPTY_UNKNOWN_SQL} THEN 1 ELSE 0 END AS empty_unknown
      FROM ${priceTable} price
    )
    SELECT measured.source_snapshot_id,
      snapshots.status AS source_snapshot_status,
      measured.amount_state,
      measured.currency,
      measured.basis,
      count(*) AS rows,
      sum(measured.estimated_payload_bytes) AS estimated_payload_bytes,
      sum(measured.empty_unknown) AS empty_unknown_rows,
      sum(CASE WHEN measured.empty_unknown = 1 THEN measured.estimated_payload_bytes ELSE 0 END)
        AS empty_unknown_estimated_payload_bytes
    FROM measured
    LEFT JOIN source_snapshots snapshots ON snapshots.id = measured.source_snapshot_id
    GROUP BY measured.source_snapshot_id, snapshots.status, measured.amount_state,
      measured.currency, measured.basis
    ORDER BY measured.source_snapshot_id, measured.amount_state, measured.currency, measured.basis
  `).all() as FootprintRow[];

  const groups = rows.map((row): PriceHistoryFootprintGroup => ({
    sourceSnapshotId: row.source_snapshot_id,
    sourceSnapshotStatus: row.source_snapshot_status,
    amountState: row.amount_state,
    currency: row.currency,
    basis: row.basis,
    rows: row.rows,
    estimatedPayloadBytes: row.estimated_payload_bytes,
    emptyUnknownRows: row.empty_unknown_rows,
    emptyUnknownEstimatedPayloadBytes: row.empty_unknown_estimated_payload_bytes,
  }));

  const snapshots = connection.sqlite
    .prepare("SELECT id, status FROM source_snapshots ORDER BY id")
    .all() as SnapshotRow[];
  const referenceStatements: Array<{
    table: string;
    relationship: "direct-snapshot" | "catalog-identity";
    rowsForSnapshot(snapshotId: string): number;
  }> = NON_PRICE_SNAPSHOT_REFERENCES.map(([table, relationship, column]) => {
    const statement = connection.sqlite.prepare(
      `SELECT count(*) AS rows FROM ${catalogTable(table)} WHERE ${column} = ?`,
    );
    return {
      table,
      relationship,
      rowsForSnapshot: snapshotId => (statement.get(snapshotId) as { rows: number }).rows,
    };
  });
  for (const [table, printingColumn, oracleColumn] of USER_CATALOG_IDENTITY_REFERENCES) {
    const statement = connection.sqlite.prepare(`
      SELECT count(*) AS rows
      FROM ${table} reference
      WHERE EXISTS(SELECT 1 FROM ${catalogTable("printings")} printing
        WHERE printing.printing_id = reference.${printingColumn} AND printing.source_snapshot_id = ?)
        OR EXISTS(SELECT 1 FROM ${catalogTable("oracle_cards")} oracle
        WHERE oracle.oracle_id = reference.${oracleColumn} AND oracle.source_snapshot_id = ?)
    `);
    referenceStatements.push({
      table,
      relationship: "catalog-identity",
      rowsForSnapshot: snapshotId => (
        statement.get(snapshotId, snapshotId) as { rows: number }
      ).rows,
    });
  }
  const presentationStatement = connection.sqlite.prepare(`
      SELECT count(*) AS rows
      FROM deck_presentations presentation
      WHERE EXISTS(SELECT 1 FROM ${retained ? "original_art_images" : "printing_images"} image
        WHERE image.printing_id = presentation.artwork_printing_id
        AND image.face_index = presentation.artwork_face_index AND image.source_snapshot_id = ?)
    `);
  referenceStatements.push({
    table: "deck_presentations",
    relationship: "catalog-identity",
    rowsForSnapshot: snapshotId => (
      presentationStatement.get(snapshotId) as { rows: number }
    ).rows,
  });
  const snapshotReferences = snapshots.map((snapshot): PriceHistorySnapshotReference => {
    const nonPriceReferenceTables = referenceStatements
      .map(({ table, relationship, rowsForSnapshot }) => ({
        table,
        relationship,
        rows: rowsForSnapshot(snapshot.id),
      }))
      .filter(reference => reference.rows > 0);
    return {
      sourceSnapshotId: snapshot.id,
      sourceSnapshotStatus: snapshot.status,
      nonPriceReferenceRows: nonPriceReferenceTables.reduce(
        (total, reference) => total + reference.rows,
        0,
      ),
      nonPriceReferenceTables,
    };
  });

  const totals = groups.reduce(
    (result, group) => ({
      rows: result.rows + group.rows,
      estimatedPayloadBytes: result.estimatedPayloadBytes + group.estimatedPayloadBytes,
      knownAmountRows: result.knownAmountRows + (group.amountState === "known" ? group.rows : 0),
      evidenceOnlyRows: result.evidenceOnlyRows
        + (group.amountState === "unknown" ? group.rows - group.emptyUnknownRows : 0),
      emptyUnknownRows: result.emptyUnknownRows + group.emptyUnknownRows,
    }),
    { rows: 0, estimatedPayloadBytes: 0, knownAmountRows: 0, evidenceOnlyRows: 0, emptyUnknownRows: 0 },
  );
  const estimatedReclaimablePayloadBytes = groups.reduce(
    (total, group) => total + group.emptyUnknownEstimatedPayloadBytes,
    0,
  );

  return {
    ...(retained ? { retainedHistory: retainedPriceInventory(connection, totals.rows) } : {}),
    byteMeasure: "estimated-row-payload",
    totals,
    groups,
    snapshotReferences,
    retentionProjections: [{
      policy: "evidence-free-daily-estimate-only",
      candidateRows: totals.emptyUnknownRows,
      estimatedReclaimablePayloadBytes,
    }],
  };
}

function retainedPriceInventory(connection: DatabaseConnection, uniqueRows: number) {
  const components = connection.sqlite.prepare(`SELECT generation_id AS generationId,count(*) AS rows
    FROM retained_price_origins GROUP BY generation_id ORDER BY generation_id`).all() as Array<{ generationId: string; rows: number }>;
  const physicalRows = components.reduce((total, component) => total + component.rows, 0);
  return { physicalRows, duplicateRows: physicalRows - uniqueRows, components,
    identity: "all-observation-evidence-fields" as const };
}

/** Bounded, deterministic retained-history page with every component-local origin. */
export function readRetainedPriceHistory(connection: DatabaseConnection, options: { limit?: number; offset?: number } = {}) {
  if (!isCatalogReadView(connection)) throw new Error("Retained history requires a verified split catalog lease");
  const limit = options.limit ?? 100;
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Invalid retained history page");
  }
  const rows = connection.sqlite.prepare(`SELECT * FROM retained_price_observations ORDER BY id LIMIT ? OFFSET ?`)
    .all(limit, offset) as Array<Record<string, string | number | null> & { id: string }>;
  const origins = connection.sqlite.prepare(`SELECT generation_id AS generationId,local_row_id AS rowId
    FROM retained_price_origins WHERE observation_key=? ORDER BY generation_id,local_row_id`);
  return rows.map(({ id, ...observation }) => ({ observationKey: id, observation,
    origins: origins.all(id) as Array<{ generationId: string; rowId: number }> }));
}
