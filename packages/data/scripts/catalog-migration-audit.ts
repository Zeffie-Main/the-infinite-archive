// Read-only audit for synthetic schema-15 rehearsal. Not a migrator or app API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DatabaseConnection } from "../src/database.js";
import { assertDatabaseIntegrity } from "../src/backup.js";
import { getSchemaVersion } from "../src/migrations.js";

export const catalogTables = [
  "oracle_cards", "card_faces", "oracle_name_aliases", "printings", "printing_name_aliases",
  "printing_finishes", "printing_images", "printing_face_facts", "card_relations",
  "price_observations", "commander_catalog_fact_snapshots", "commander_catalog_facts",
] as const;
export const userTables = [
  "import_batches", "import_rows", "inventory_lots", "collection_sources", "collection_snapshots",
  "collection_source_heads", "collection_snapshot_lots", "decks", "deck_versions", "deck_heads",
  "deck_entries", "deck_presentations", "commander_rules_profiles", "commander_rules_profile_heads",
] as const;
const provenanceTables = ["source_snapshots"];
const metadataTables = ["app_metadata", "__drizzle_migrations"];
const allTables = [...catalogTables, ...userTables, ...provenanceTables, ...metadataTables];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function identifier(value: string): string { return `"${value.replaceAll('"', '""')}"`; }

interface ForeignKeyRow {
  id: number; seq: number; table: string; from: string; to: string;
  on_update: string; on_delete: string;
}
interface SchemaObject { type: string; name: string; tbl_name: string; sql: string | null }

export function auditSchema15(connection: DatabaseConnection) {
  assert.equal(getSchemaVersion(connection), 15, "Rehearsal only supports schema 15");
  assertDatabaseIntegrity(connection.sqlite);
  const objects = connection.sqlite.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`).all() as SchemaObject[];
  const names = objects.filter(object => object.type === "table").map(object => object.name).sort();
  assert.deepEqual(names, [...allTables].sort(), "Unclassified or missing table: review ownership first");
  const tableReports = names.map(table => {
    const columns = connection.sqlite.prepare(`PRAGMA table_info(${identifier(table)})`).all() as {
      name: string; type: string; notnull: number; pk: number;
    }[];
    // Retain compact hashes for canonical sorting, rather than every decoded row.
    // This preserves existing evidence while allowing full-size authored fixtures.
    const rowHashes: string[] = [];
    for (const row of connection.sqlite.prepare(`SELECT * FROM ${identifier(table)}`).iterate()) rowHashes.push(hash(JSON.stringify(row)));
    rowHashes.sort();
    const foreignKeys = connection.sqlite.prepare(`PRAGMA foreign_key_list(${identifier(table)})`).all() as ForeignKeyRow[];
    const indexes = connection.sqlite.prepare(`PRAGMA index_list(${identifier(table)})`).all();
    return {
      table, owner: (catalogTables as readonly string[]).includes(table) ? "catalog"
        : (userTables as readonly string[]).includes(table) ? "user"
        : provenanceTables.includes(table) ? "provenance" : "metadata",
      rows: rowHashes.length, rowsSha256: hash(JSON.stringify(rowHashes)), columns, foreignKeys, indexes,
    };
  });
  const crossBoundaryForeignKeys = tableReports.filter(table => table.owner === "user").flatMap(table => {
    const groups = new Map<number, ForeignKeyRow[]>();
    for (const fk of table.foreignKeys) {
      if (!(catalogTables as readonly string[]).includes(fk.table) && !provenanceTables.includes(fk.table)) continue;
      groups.set(fk.id, [...(groups.get(fk.id) ?? []), fk]);
    }
    return [...groups.entries()].map(([id, rows]) => ({ table: table.table, id,
      target: rows[0]!.table, columns: rows.sort((a, b) => a.seq - b.seq).map(row => ({ from: row.from, to: row.to })),
      onDelete: rows[0]!.on_delete, onUpdate: rows[0]!.on_update }));
  });
  return { schemaVersion: 15, schemaSha256: hash(JSON.stringify(objects)), tables: tableReports,
    crossBoundaryForeignKeys, triggers: objects.filter(object => object.type === "trigger"),
    // Sequence values are part of copy reconciliation too, not a split allocation policy.
    sequences: connection.sqlite.prepare("SELECT name,seq FROM sqlite_sequence ORDER BY name").all() };
}

export function assertSameLogicalDatabase(before: ReturnType<typeof auditSchema15>, after: ReturnType<typeof auditSchema15>): void {
  assert.equal(after.schemaSha256, before.schemaSha256, "Schema/index/trigger drift");
  assert.deepEqual(after.tables.map(({ table, rows, rowsSha256 }) => ({ table, rows, rowsSha256 })),
    before.tables.map(({ table, rows, rowsSha256 }) => ({ table, rows, rowsSha256 })), "Row/provenance mismatch");
  assert.deepEqual(after.sequences, before.sequences, "Sequence mismatch");
}
