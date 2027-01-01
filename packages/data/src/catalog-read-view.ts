import assert from "node:assert/strict";
import { normalizeCatalogName } from "@mtg-tool/shared";
import type Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { registerBoosterKind } from "./booster-kind.js";
import type { DatabaseConnection } from "./database.js";
import * as schema from "./schema.js";
import { immutableCatalogUri, openImmutableCatalog, type VerifiedCatalogFileLease } from "./catalog-verified-files.js";

interface Component {
  generationId: string;
  path: string;
  sourceSnapshotIds?: readonly string[];
}
export interface GuardedCatalogReadComponent<T> extends Component {
  lease: VerifiedCatalogFileLease<T>;
}
export interface OriginalArtMapping {
  generationId: string;
  printingId: string;
  faceIndex: number;
}
// Columns added after the frozen schema-15 candidate shape. A component without one reads as
// "no value" (no flavor name, unknown printing kind, only printed aliases), so mixed old/new components share one view shape.
const additiveColumns: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  printings: {
    flavor_name: "NULL",
    promo: "NULL",
    promo_types_json: "NULL",
    full_art: "NULL",
    border_color: "NULL",
    frame_effects_json: "NULL",
    set_type: "NULL",
    variation: "NULL",
  },
  printing_name_aliases: { alias_kind: "'printed'", face_index: "-1" },
};
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

// A stable symbol also recognizes the adapter across source/built package copies.
// This is an internal compatibility marker, not a substitute for opener verification.
const readViewMarker = Symbol.for("mtg-tool.catalog-read-view");
/** Identifies split-schema SELECT projections; native readonly enforcement is independent. */
export const isCatalogReadView = (connection: DatabaseConnection) =>
  (connection as DatabaseConnection & { [readViewMarker]?: boolean })[readViewMarker] === true;

// Compatibility SELECT views for card/set and collection display/export owners.
// Original art and retained history have separate projections below.
// Parent selection is atomic: a missing child in the chosen component stays missing.
const families = [
  ["oracle_cards", "oracle_cards", "oracle_id"],
  ["card_faces", "oracle_cards", "oracle_id"],
  ["oracle_name_aliases", "oracle_cards", "oracle_id"],
  ["printings", "printings", "printing_id"],
  ["printing_name_aliases", "printings", "printing_id"],
  ["printing_finishes", "printings", "printing_id"],
  ["printing_images", "printings", "printing_id"],
  ["printing_face_facts", "printings", "printing_id"],
  ["card_relations", "printings", "source_printing_id"],
  ["price_observations", "printings", "printing_id"],
] as const;

/** Caller retains each proof lease until this connection and all its statements close. */
export function createGuardedCatalogReadView<T>(
  sqlite: Database.Database,
  components: readonly GuardedCatalogReadComponent<T>[],
  activeSourceId: string,
  originalArt: readonly OriginalArtMapping[] = [],
  displayComponentCount = components.length,
): DatabaseConnection {
  let connection: DatabaseConnection | undefined;
  try {
    for (const component of components) {
      assert.equal(component.path, component.lease.identity.path, "Catalog attachment differs from its guarded proof");
      // Probe actual URI interpretation before ATTACH; readonly alone permits unverified WAL.
      const probe = openImmutableCatalog(component.lease);
      probe.close();
    }
    connection = createCatalogReadView(
      sqlite,
      components.map((component) => ({
        ...component,
        path: immutableCatalogUri(component.path),
      })),
      activeSourceId,
      originalArt,
      displayComponentCount,
    );
    for (const component of components) component.lease.assertHeld();
    return connection;
  } catch (error) {
    if (sqlite.open) sqlite.close();
    throw error;
  }
}

/** Internal adapter: inputs must already have passed the coordinator's hash/schema/closure checks. */
export function createCatalogReadView(
  sqlite: Database.Database,
  components: readonly Component[],
  activeSourceId: string,
  originalArt: readonly OriginalArtMapping[] = [],
  displayComponentCount = components.length,
): DatabaseConnection {
  assert(
    components.length > 0 && components.length <= 10,
    "Catalog reader supports one through ten attached components",
  );
  assert.equal(new Set(components.map((component) => component.generationId)).size, components.length);
  const aliases = components.map((_, index) => `catalog_${index}`);
  assert(
    Number.isSafeInteger(displayComponentCount) &&
      displayComponentCount > 0 &&
      displayComponentCount <= components.length,
  );
  const displayAliases = aliases.slice(0, displayComponentCount);
  sqlite.function("fold_name", { deterministic: true }, normalizeCatalogName);
  registerBoosterKind(sqlite);
  sqlite.pragma("query_only=OFF"); // Main is natively readonly; TEMP views require this briefly.
  try {
    components.forEach((component, index) => {
      // ATTACH inherits native readonly flags. Guarded production callers also
      // supply an immutable URI so no new sidecar can change verified evidence.
      assert(sqlite.readonly, "Catalog attachments require a natively readonly main connection");
      sqlite.prepare(`ATTACH DATABASE ? AS ${aliases[index]}`).run(component.path);
    });
    const tableColumns = (alias: string, table: string) =>
      (sqlite.prepare(`PRAGMA ${alias}.table_info(${quote(table)})`).all() as { name: string }[]).map((c) => c.name);
    const widest = new Map<string, string[]>();
    for (const table of Object.keys(additiveColumns)) {
      const all = aliases.map((alias) => tableColumns(alias, table));
      const columns = all.reduce((best, own) => (own.length > best.length ? own : best));
      for (const own of all)
        for (const name of columns)
          assert(own.includes(name) || name in additiveColumns[table]!, `Catalog component lacks ${table}.${name}`);
      widest.set(table, columns);
    }
    // Explicit, ordered columns for tables with additive columns; plain t.* for the rest.
    const projectionOf = (alias: string, table: string) => {
      const columns = widest.get(table);
      if (!columns) return "t.*";
      const own = tableColumns(alias, table);
      return columns
        .map((name) => (own.includes(name) ? `t.${quote(name)}` : `${additiveColumns[table]![name]} AS ${quote(name)}`))
        .join(",");
    };
    const branches = (table: string, predicate: (index: number) => string) =>
      displayAliases
        .map(
          (alias, index) =>
            `SELECT ${projectionOf(alias, table)} FROM ${alias}.${quote(table)} t WHERE ${predicate(index)}`,
        )
        .join(" UNION ALL ");
    for (const [table, parent, column] of families) {
      const parentColumn = table === "card_relations" ? "printing_id" : column;
      const sql = branches(
        table,
        (index) =>
          aliases
            .slice(0, index)
            .map(
              (alias) =>
                `NOT EXISTS(SELECT 1 FROM ${alias}.${quote(parent)} p WHERE p.${quote(parentColumn)}=t.${quote(column)})`,
            )
            .join(" AND ") || "1",
      );
      sqlite.exec(`CREATE TEMP VIEW ${quote(table)} AS ${sql}`);
      // Active search and directory queries need only components whose verified manifest
      // contains the active source. Keep parent precedence even when the
      // earlier component does not supply that source; never borrow a child
      // from a shadowed historical parent.
      {
        const activeBranches = displayAliases.flatMap((alias, index) => {
          if (components[index]!.sourceSnapshotIds && !components[index]!.sourceSnapshotIds!.includes(activeSourceId))
            return [];
          const precedence = aliases
            .slice(0, index)
            .map(
              (previous) =>
                `NOT EXISTS(SELECT 1 FROM ${previous}.${quote(parent)} p WHERE p.${quote(parentColumn)}=t.${quote(column)})`,
            );
          // Only prune components here. Existing alias/printing predicates
          // define active eligibility; a legacy canonical parent or image
          // can correctly retain historical source provenance.
          return [
            `SELECT ${projectionOf(alias, table)} FROM ${alias}.${quote(table)} t WHERE ${precedence.join(" AND ") || "1"}`,
          ];
        });
        sqlite.exec(
          `CREATE TEMP VIEW ${quote(`active_search_${table}`)} AS ${activeBranches.join(" UNION ALL ") || `SELECT * FROM catalog_0.${quote(table)} WHERE 0`}`,
        );
      }
    }
    for (const [table, keys] of [
      ["commander_catalog_fact_snapshots", ["source_snapshot_id"]],
      ["commander_catalog_facts", ["source_snapshot_id", "oracle_id"]],
    ] as const) {
      sqlite.exec(
        `CREATE TEMP VIEW ${quote(table)} AS ${branches(
          table,
          (index) =>
            aliases
              .slice(0, index)
              .map(
                (alias) =>
                  `NOT EXISTS(SELECT 1 FROM ${alias}.${quote(table)} p WHERE ${keys.map((key) => `p.${quote(key)}=t.${quote(key)}`).join(" AND ")})`,
              )
              .join(" AND ") || "1",
        )}`,
      );
    }
    const columns = sqlite.prepare("PRAGMA catalog_0.table_info(source_snapshots)").all() as { name: string }[];
    const projection = columns
      .map(({ name }) =>
        name === "status"
          ? `CASE WHEN t.id=${literal(activeSourceId)} THEN 'active' ELSE 'superseded' END AS status`
          : `t.${quote(name)}`,
      )
      .join(",");
    const sources = aliases
      .map(
        (alias, index) =>
          `SELECT ${projection} FROM ${alias}.source_snapshots t WHERE ${
            aliases
              .slice(0, index)
              .map((previous) => `NOT EXISTS(SELECT 1 FROM ${previous}.source_snapshots p WHERE p.id=t.id)`)
              .join(" AND ") || "1"
          }`,
      )
      .join(" UNION ALL ");
    sqlite.exec(`CREATE TEMP VIEW source_snapshots AS ${sources}`);
    // Active search has one source authority. Prune retained source branches
    // before alias scans, while keeping the full source view for history/pins.
    const activeSources = aliases.flatMap((alias, index) => {
      if (components[index]!.sourceSnapshotIds && !components[index]!.sourceSnapshotIds!.includes(activeSourceId))
        return [];
      const precedence = aliases
        .slice(0, index)
        .map((previous) => `NOT EXISTS(SELECT 1 FROM ${previous}.source_snapshots p WHERE p.id=t.id)`);
      return [
        `SELECT ${projection} FROM ${alias}.source_snapshots t WHERE t.id=${literal(activeSourceId)}${precedence.length ? ` AND ${precedence.join(" AND ")}` : ""}`,
      ];
    });
    sqlite.exec(
      `CREATE TEMP VIEW active_search_source_snapshots AS ${activeSources.join(" UNION ALL ") || "SELECT * FROM source_snapshots WHERE 0"}`,
    );
    // Bind only saved presentation faces to their verified dependency mapping.
    // Ordinary current printing children still obey atomic parent selection.
    const artByComponent = new Map<number, OriginalArtMapping[]>();
    for (const mapping of originalArt) {
      const index = components.findIndex((component) => component.generationId === mapping.generationId);
      assert(index >= 0, "Original art component missing from verified set");
      assert(Number.isSafeInteger(mapping.faceIndex), "Original art face index must be an integer");
      const entries = artByComponent.get(index) ?? [];
      entries.push(mapping);
      artByComponent.set(index, entries);
    }
    const artBranches = [...artByComponent].map(
      ([index, entries]) =>
        `SELECT t.* FROM ${aliases[index]}.printing_images t WHERE (t.printing_id,t.face_index) IN (VALUES ${entries
          .map((mapping) => `(${literal(mapping.printingId)},${mapping.faceIndex})`)
          .join(",")})`,
    );
    sqlite.exec(
      `CREATE TEMP VIEW original_art_images AS ${artBranches.join(" UNION ALL ") || "SELECT * FROM catalog_0.printing_images WHERE 0"}`,
    );
    // History is independent of current parent precedence. Local integer IDs
    // never identify observations across files; all evidence fields do.
    const priceColumns = (sqlite.prepare("PRAGMA catalog_0.table_info(price_observations)").all() as { name: string }[])
      .map((column) => column.name)
      .filter((name) => name !== "id");
    const priceValues = priceColumns.map((name) => `t.${quote(name)}`).join(",");
    sqlite.exec(
      `CREATE TEMP VIEW retained_price_origins AS ${aliases
        .map(
          (alias, index) =>
            `SELECT ${literal(components[index]!.generationId)} AS generation_id,t.id AS local_row_id,
        json_array(${priceValues}) AS observation_key,${priceValues} FROM ${alias}.price_observations t`,
        )
        .join(" UNION ALL ")}`,
    );
    sqlite.exec(`CREATE TEMP VIEW retained_price_observations AS SELECT DISTINCT observation_key AS id,
      ${priceColumns.map(quote).join(",")} FROM retained_price_origins`);
    for (const table of [
      "commander_catalog_fact_snapshots",
      "commander_catalog_facts",
      "oracle_cards",
      "oracle_name_aliases",
      "printings",
      "printing_name_aliases",
      "card_relations",
      "printing_images",
      "printing_face_facts",
    ]) {
      sqlite.exec(
        `CREATE TEMP VIEW ${quote(`retained_${table}`)} AS ${aliases.map((alias) => `SELECT ${projectionOf(alias, table)} FROM ${alias}.${quote(table)} t`).join(" UNION ")}`,
      );
    }
  } finally {
    sqlite.pragma("query_only=ON");
  }
  const connection = {
    sqlite,
    db: drizzle(sqlite, { schema }),
    close() {
      sqlite.close();
    },
  };
  Object.defineProperty(connection, readViewMarker, { value: true });
  return connection;
}

/**
 * Same read view whose `sqlite.prepare` returns one statement per SQL text. Planning a statement over the
 * UNION views costs milliseconds while executing it costs well under one, so a long-lived reader plans each
 * shape once. Only for a connection that serves one fixed set of queries: the cache is per SQL text and a
 * cached statement keeps any `pluck`/`raw` mode it was given. shortcut: oldest-first eviction, not LRU.
 */
export function createStatementCachedConnection(connection: DatabaseConnection, limit = 64): DatabaseConnection {
  const target = connection.sqlite;
  const statements = new Map<string, Database.Statement>();
  const cached = new Proxy(target, {
    get(_, property) {
      if (property === "prepare")
        return (sql: string) => {
          let statement = statements.get(sql);
          if (!statement) {
            if (statements.size >= limit) statements.delete(statements.keys().next().value!);
            statement = target.prepare(sql);
            statements.set(sql, statement);
          }
          return statement;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const wrapped = { ...connection, sqlite: cached };
  Object.defineProperty(wrapped, readViewMarker, { value: true });
  return wrapped;
}
