import {
  type CommanderCatalogLegalityProjection,
  commanderCatalogLegalityProjectionSchema,
  oracleIdSchema,
} from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { SCRYFALL_CATALOG_SOURCE_SCHEMA } from "./catalog-source.js";
import {
  activeCommanderFactsRow,
  independentCommanderFactsSnapshot,
  readIndependentCommanderFacts,
} from "./commander-facts-store.js";

export const COMMANDER_CATALOG_FACT_SCHEMA_VERSION = 1 as const;

export interface CommanderCatalogSnapshotSelector {
  provider?: string;
  feed?: string;
}

export interface AvailableCommanderCatalogFactSnapshot {
  state: "available";
  snapshotId: string;
  provider: string;
  feed: string;
  sourceSchema: string;
  schemaVersion: typeof COMMANDER_CATALOG_FACT_SCHEMA_VERSION;
  factCount: number;
}

export interface UnavailableCommanderCatalogFactSnapshot {
  state: "unavailable";
  reason: "no-active-snapshot" | "legacy-snapshot" | "invalid-snapshot";
  snapshotId?: string;
  provider?: string;
  feed?: string;
  sourceSchema?: string;
  detail?: string;
}

export type ActiveCommanderCatalogFactSnapshot =
  | AvailableCommanderCatalogFactSnapshot
  | UnavailableCommanderCatalogFactSnapshot;

export type ActiveCommanderCatalogFactRead =
  | UnavailableCommanderCatalogFactSnapshot
  | (AvailableCommanderCatalogFactSnapshot & {
      projections: CommanderCatalogLegalityProjection[];
      unavailableOracleIds: string[];
    });

interface ActiveSnapshotRow {
  id: string;
  provider: string;
  feed: string;
  source_schema: string;
}

interface ManifestRow {
  schema_version: number;
  fact_count: number;
}

interface FactRow {
  source_snapshot_id: string;
  oracle_id: string;
  schema_version: number;
  facts_json: string;
}

/**
 * Report whether the selected active catalog has a complete stored legality-fact
 * projection. An active legacy snapshot has no manifest and stays explicitly
 * unavailable rather than inheriting or deriving facts from newer storage.
 */
export function getActiveCommanderCatalogFactSnapshot(
  connection: DatabaseConnection,
  selector: CommanderCatalogSnapshotSelector = {},
): ActiveCommanderCatalogFactSnapshot {
  if (
    selector.feed === "oracle_cards" ||
    (!selector.feed && !selector.provider && activeCommanderFactsRow(connection))
  ) {
    return independentCommanderFactsSnapshot(connection);
  }
  const provider = selector.provider ?? "scryfall";
  const feed = selector.feed ?? "all_cards";
  const snapshot = connection.sqlite
    .prepare(`
      SELECT id, provider, feed, source_schema
      FROM source_snapshots
      WHERE provider = ? AND feed = ? AND status = 'active'
    `)
    .get(provider, feed) as ActiveSnapshotRow | undefined;

  if (!snapshot) return { state: "unavailable", reason: "no-active-snapshot" };

  const base = {
    snapshotId: snapshot.id,
    provider: snapshot.provider,
    feed: snapshot.feed,
    sourceSchema: snapshot.source_schema,
  };
  const manifest = connection.sqlite
    .prepare(`
      SELECT schema_version, fact_count
      FROM commander_catalog_fact_snapshots
      WHERE source_snapshot_id = ?
    `)
    .get(snapshot.id) as ManifestRow | undefined;

  if (!manifest) {
    return { state: "unavailable", reason: "legacy-snapshot", ...base };
  }
  // v11 added coverage for reversible printings, leaving existing v10 projections valid.
  if (
    snapshot.source_schema !== SCRYFALL_CATALOG_SOURCE_SCHEMA &&
    snapshot.source_schema !== "scryfall-card-object-v10"
  ) {
    return {
      state: "unavailable",
      reason: "invalid-snapshot",
      ...base,
      detail: "Unsupported Commander normalization version.",
    };
  }
  if (manifest.schema_version !== COMMANDER_CATALOG_FACT_SCHEMA_VERSION) {
    return {
      state: "unavailable",
      reason: "invalid-snapshot",
      ...base,
      detail: `Unsupported Commander catalog fact schema ${manifest.schema_version}.`,
    };
  }

  const actualCount = countSnapshotFacts(connection, snapshot.id);
  if (manifest.fact_count <= 0 || manifest.fact_count !== actualCount) {
    return {
      state: "unavailable",
      reason: "invalid-snapshot",
      ...base,
      detail: `Commander catalog fact manifest expected ${manifest.fact_count} rows; found ${actualCount}.`,
    };
  }

  return {
    state: "available",
    ...base,
    schemaVersion: COMMANDER_CATALOG_FACT_SCHEMA_VERSION,
    factCount: actualCount,
  };
}

/**
 * Read only facts from one active snapshot. Missing Oracle identities are
 * returned separately, and a malformed stored projection makes the entire read
 * unavailable so callers cannot accidentally combine partial or mixed facts.
 */
export function readActiveCommanderCatalogFacts(
  connection: DatabaseConnection,
  oracleIds: readonly string[],
  selector: CommanderCatalogSnapshotSelector = {},
): ActiveCommanderCatalogFactRead {
  if (
    selector.feed === "oracle_cards" ||
    (!selector.feed && !selector.provider && activeCommanderFactsRow(connection))
  ) {
    return readIndependentCommanderFacts(connection, oracleIds);
  }
  const snapshot = getActiveCommanderCatalogFactSnapshot(connection, selector);
  if (snapshot.state === "unavailable") return snapshot;

  const requested = [...new Set(oracleIds.map((oracleId) => oracleIdSchema.parse(oracleId)))];
  if (requested.length === 0) {
    return { ...snapshot, projections: [], unavailableOracleIds: [] };
  }

  const statement = connection.sqlite.prepare(`
    SELECT source_snapshot_id, oracle_id, schema_version, facts_json
    FROM commander_catalog_facts
    WHERE source_snapshot_id = ? AND oracle_id = ?
  `);
  const projections: CommanderCatalogLegalityProjection[] = [];
  const unavailableOracleIds: string[] = [];
  for (const oracleId of requested) {
    const row = statement.get(snapshot.snapshotId, oracleId) as FactRow | undefined;
    if (!row) {
      unavailableOracleIds.push(oracleId);
      continue;
    }
    try {
      projections.push(parseFactRow(row));
    } catch (error) {
      return {
        state: "unavailable",
        reason: "invalid-snapshot",
        snapshotId: snapshot.snapshotId,
        provider: snapshot.provider,
        feed: snapshot.feed,
        sourceSchema: snapshot.sourceSchema,
        detail: error instanceof Error ? error.message : "Stored Commander catalog facts are invalid.",
      };
    }
  }

  return { ...snapshot, projections, unavailableOracleIds };
}

/** Validate every row in a staged snapshot before the active-snapshot switch. */
export function assertCommanderCatalogFactSnapshot(
  connection: DatabaseConnection,
  snapshotId: string,
  expectedOracleCount: number,
): { schemaVersion: typeof COMMANDER_CATALOG_FACT_SCHEMA_VERSION; factCount: number } {
  const manifests = connection.sqlite
    .prepare(`
      SELECT schema_version, fact_count
      FROM commander_catalog_fact_snapshots
      WHERE source_snapshot_id = ?
    `)
    .all(snapshotId) as ManifestRow[];
  if (manifests.length !== 1) {
    throw new Error("Staging catalog must contain one Commander legality-fact manifest.");
  }
  const manifest = manifests[0]!;
  if (manifest.schema_version !== COMMANDER_CATALOG_FACT_SCHEMA_VERSION) {
    throw new Error(`Unsupported staged Commander catalog fact schema ${manifest.schema_version}.`);
  }

  const rows = connection.sqlite
    .prepare(`
      SELECT source_snapshot_id, oracle_id, schema_version, facts_json
      FROM commander_catalog_facts
      WHERE source_snapshot_id = ?
      ORDER BY oracle_id
    `)
    .all(snapshotId) as FactRow[];
  if (manifest.fact_count !== rows.length || rows.length !== expectedOracleCount) {
    throw new Error(
      `Staged Commander catalog facts are incomplete: expected ${expectedOracleCount}, manifest ${manifest.fact_count}, found ${rows.length}.`,
    );
  }
  for (const row of rows) parseFactRow(row);

  return {
    schemaVersion: COMMANDER_CATALOG_FACT_SCHEMA_VERSION,
    factCount: rows.length,
  };
}

function parseFactRow(row: FactRow): CommanderCatalogLegalityProjection {
  if (row.schema_version !== COMMANDER_CATALOG_FACT_SCHEMA_VERSION) {
    throw new Error(`Commander catalog fact row uses unsupported schema ${row.schema_version}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(row.facts_json);
  } catch (error) {
    throw new Error(`Commander catalog facts for ${row.oracle_id} are not valid JSON.`, {
      cause: error,
    });
  }
  const projection = commanderCatalogLegalityProjectionSchema.parse(raw);
  if (
    projection.oracleId !== row.oracle_id ||
    projection.sourceSnapshotId !== row.source_snapshot_id ||
    projection.schemaVersion !== row.schema_version
  ) {
    throw new Error(`Commander catalog facts for ${row.oracle_id} do not match their storage keys.`);
  }
  return projection;
}

function countSnapshotFacts(connection: DatabaseConnection, snapshotId: string): number {
  return (
    connection.sqlite
      .prepare(`
        SELECT count(*) AS count
        FROM commander_catalog_facts
        WHERE source_snapshot_id = ?
      `)
      .get(snapshotId) as { count: number }
  ).count;
}
