import { readFileSync } from "node:fs";
import {
  commanderCatalogLegalityProjectionSchema,
  commanderFactsStatusResponseSchema,
  oracleIdSchema,
  sourceSnapshotRefSchema,
  type CommanderCatalogLegalityProjection,
} from "@mtg-tool/shared";
import type Database from "better-sqlite3";
import type { DatabaseConnection } from "./database.js";
import type { ActiveCommanderCatalogFactRead, ActiveCommanderCatalogFactSnapshot } from "./commander-catalog-store.js";

export const COMMANDER_FACTS_SOURCE_SCHEMA = "scryfall-oracle-cards-commander-v2";
export const commanderFactsTables = ["commander_fact_snapshots", "commander_facts"] as const;

/** Same reviewed DDL as migration 16, without changing a split store's historical app metadata. */
export function installCommanderFactsSchema(db: Database.Database): void {
  const sql = readFileSync(new URL("../drizzle/0015_colossal_roughhouse.sql", import.meta.url), "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) {
    if (!statement.includes("UPDATE app_metadata")) db.exec(statement);
  }
}

export function hasCommanderFactsSchema(connection: DatabaseConnection): boolean {
  return !!connection.sqlite
    .prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='commander_fact_snapshots'")
    .get();
}

export interface CommanderFactsSnapshotRow {
  id: string;
  provider: string;
  feed: string;
  provider_updated_at: string;
  retrieved_at: string;
  content_sha256: string;
  source_schema: string;
  schema_version: number;
  fact_count: number;
  status: string;
}

export function activeCommanderFactsRow(connection: DatabaseConnection): CommanderFactsSnapshotRow | undefined {
  if (!hasCommanderFactsSchema(connection)) return undefined;
  return connection.sqlite.prepare("SELECT * FROM commander_fact_snapshots WHERE status='active'").get() as
    | CommanderFactsSnapshotRow
    | undefined;
}

export function commanderFactsStatus(connection: DatabaseConnection) {
  const row = activeCommanderFactsRow(connection);
  const valid = independentCommanderFactsSnapshot(connection).state === "available";
  return commanderFactsStatusResponseSchema.parse({
    supported: hasCommanderFactsSchema(connection),
    active:
      row && valid
        ? {
            snapshotId: row.id,
            provider: row.provider,
            feed: row.feed,
            providerUpdatedAt: row.provider_updated_at,
            retrievedAt: row.retrieved_at,
            contentSha256: row.content_sha256,
            sourceSchema: row.source_schema,
            schemaVersion: row.schema_version,
            factCount: row.fact_count,
          }
        : null,
    refresh: { state: "idle" },
  });
}

export function independentCommanderFactsSnapshot(
  connection: DatabaseConnection,
  snapshotId?: string,
): ActiveCommanderCatalogFactSnapshot {
  const row =
    snapshotId && hasCommanderFactsSchema(connection)
      ? (connection.sqlite.prepare("SELECT * FROM commander_fact_snapshots WHERE id=?").get(snapshotId) as
          | CommanderFactsSnapshotRow
          | undefined)
      : activeCommanderFactsRow(connection);
  if (!row) return { state: "unavailable", reason: "no-active-snapshot" };
  const base = { snapshotId: row.id, provider: row.provider, feed: row.feed, sourceSchema: row.source_schema };
  const provenance = sourceSnapshotRefSchema.safeParse({
    schemaVersion: 1,
    snapshotId: row.id,
    provider: row.provider,
    feed: row.feed,
    providerUpdatedAt: { state: "known", value: row.provider_updated_at },
    retrievedAt: row.retrieved_at,
    contentSha256: row.content_sha256,
    sourceSchema: row.source_schema,
  });
  const count = (
    connection.sqlite.prepare("SELECT count(*) count FROM commander_facts WHERE source_snapshot_id=?").get(row.id) as {
      count: number;
    }
  ).count;
  if (
    !provenance.success ||
    row.provider !== "scryfall" ||
    row.feed !== "oracle_cards" ||
    row.schema_version !== 1 ||
    row.fact_count <= 0 ||
    count !== row.fact_count ||
    row.source_schema !== COMMANDER_FACTS_SOURCE_SCHEMA
  ) {
    return {
      state: "unavailable",
      reason: "invalid-snapshot",
      ...base,
      detail: "Independent Commander facts manifest is incompatible or incomplete.",
    };
  }
  return { state: "available", ...base, schemaVersion: 1, factCount: count };
}

export function readIndependentCommanderFacts(
  connection: DatabaseConnection,
  oracleIds: readonly string[],
  snapshotId?: string,
): ActiveCommanderCatalogFactRead {
  const snapshot = independentCommanderFactsSnapshot(connection, snapshotId);
  if (snapshot.state !== "available") return snapshot;
  const projections: CommanderCatalogLegalityProjection[] = [];
  const unavailableOracleIds: string[] = [];
  const query = connection.sqlite.prepare("SELECT * FROM commander_facts WHERE source_snapshot_id=? AND oracle_id=?");
  for (const id of new Set(oracleIds.map((id) => oracleIdSchema.parse(id)))) {
    const row = query.get(snapshot.snapshotId, id) as { oracle_id: string; facts_json: string } | undefined;
    if (!row) {
      unavailableOracleIds.push(id);
      continue;
    }
    try {
      projections.push(parseIndependentCommanderFact(row, snapshot.snapshotId));
    } catch {
      return {
        state: "unavailable",
        reason: "invalid-snapshot",
        snapshotId: snapshot.snapshotId,
        detail: "Independent Commander facts do not match their storage keys.",
      };
    }
  }
  return { ...snapshot, projections, unavailableOracleIds };
}

export function parseIndependentCommanderFact(
  row: { oracle_id: string; facts_json: string; english_name?: string; schema_version?: number },
  snapshotId: string,
): CommanderCatalogLegalityProjection {
  const projection = commanderCatalogLegalityProjectionSchema.parse(JSON.parse(row.facts_json));
  if (projection.oracleId !== row.oracle_id || projection.sourceSnapshotId !== snapshotId)
    throw new Error("Commander facts storage keys disagree.");
  if (
    (row.english_name !== undefined && projection.englishName !== row.english_name) ||
    (row.schema_version !== undefined && row.schema_version !== 1)
  )
    throw new Error("Commander facts stored name or schema disagrees.");
  return projection;
}
