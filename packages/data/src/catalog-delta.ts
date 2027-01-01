import { assertCommanderCatalogFactSnapshot } from "./commander-catalog-store.js";
import type { DatabaseConnection } from "./database.js";

/** Largest share of staged printings (or Oracle identities) a delta may rewrite before a full activation is safer. */
const CATALOG_DELTA_MAX_CHANGED_FRACTION = 0.05;

export interface CatalogDeltaCounts {
  stagedPrintings: number;
  newPrintings: number;
  changedPrintings: number;
  /** Counted toward the threshold; the full path also keeps them (lots and decks may reference them). */
  removedPrintings: number;
  unchangedPrintings: number;
  changedOracles: number;
}

export type CatalogDeltaDecision =
  | { mode: "delta"; counts: CatalogDeltaCounts }
  | { mode: "full"; reason: string; counts?: CatalogDeltaCounts };

interface Spec {
  table: string;
  entity: string;
  ids: "oracles" | "printings";
  /** Staged parent table and key that bound the reverse (rows only the active catalog has) check. */
  parent?: [table: string, key: string];
}

const SPECS: readonly Spec[] = [
  { table: "oracle_cards", entity: "oracle_id", ids: "oracles" },
  { table: "card_faces", entity: "oracle_id", ids: "oracles", parent: ["oracle_cards", "oracle_id"] },
  { table: "oracle_name_aliases", entity: "oracle_id", ids: "oracles", parent: ["oracle_cards", "oracle_id"] },
  { table: "printings", entity: "printing_id", ids: "printings" },
  { table: "printing_finishes", entity: "printing_id", ids: "printings", parent: ["printings", "printing_id"] },
  { table: "printing_images", entity: "printing_id", ids: "printings", parent: ["printings", "printing_id"] },
  { table: "printing_face_facts", entity: "printing_id", ids: "printings", parent: ["printings", "printing_id"] },
  { table: "printing_name_aliases", entity: "printing_id", ids: "printings", parent: ["printings", "printing_id"] },
  { table: "card_relations", entity: "source_printing_id", ids: "printings", parent: ["printings", "printing_id"] },
];

/** Tables whose rows carry a snapshot id that unchanged rows must adopt, keyed by the entity the diff tracks. */
const SNAPSHOT_STAMPED: ReadonlyArray<{ step: string; table: string; entity: string; ids: Spec["ids"] }> = [
  { step: "oracle-faces-aliases", table: "oracle_cards", entity: "oracle_id", ids: "oracles" },
  { step: "oracle-faces-aliases", table: "oracle_name_aliases", entity: "oracle_id", ids: "oracles" },
  { step: "printings-finishes", table: "printings", entity: "printing_id", ids: "printings" },
  { step: "images", table: "printing_images", entity: "printing_id", ids: "printings" },
  { step: "text", table: "printing_face_facts", entity: "printing_id", ids: "printings" },
  { step: "aliases", table: "printing_name_aliases", entity: "printing_id", ids: "printings" },
  { step: "relations", table: "card_relations", entity: "source_printing_id", ids: "printings" },
];

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Compares the attached `staged_catalog` with the active catalog row by row (snapshot ids excluded) and, when the
 * change is small and unambiguous, leaves the changed Oracle and printing ids in temp tables for the apply step.
 * Any doubt returns the full path. Call inside the activation transaction, before the old head is superseded.
 */
export function planCatalogDelta(
  main: DatabaseConnection,
  snapshot: { provider: string; feed: string; source_schema: string },
  maxChangedFraction = CATALOG_DELTA_MAX_CHANGED_FRACTION,
): CatalogDeltaDecision {
  const db = main.sqlite;
  const active = db
    .prepare("SELECT id, source_schema FROM source_snapshots WHERE provider=? AND feed=? AND status='active'")
    .get(snapshot.provider, snapshot.feed) as { id: string; source_schema: string } | undefined;
  if (!active) return { mode: "full", reason: "no active snapshot to diff against" };
  if (active.source_schema !== snapshot.source_schema) return { mode: "full", reason: "source schema differs" };

  const versions = (schema: string, where: string, ...params: string[]) =>
    JSON.stringify(
      db
        .prepare(
          `SELECT schema_version v FROM ${schema}.oracle_cards ${where}
           UNION SELECT schema_version FROM ${schema}.printings ${where} ORDER BY v`,
        )
        .all(...params, ...params),
    );
  const activeVersions = versions("main", "WHERE source_snapshot_id=?", active.id);
  if (activeVersions === "[]" || activeVersions !== versions("staged_catalog", "")) {
    return { mode: "full", reason: "projection or row schema differs" };
  }
  const activeOracles = scalar(db, "SELECT count(*) FROM oracle_cards WHERE source_snapshot_id=?", active.id);
  try {
    assertCommanderCatalogFactSnapshot(main, active.id, activeOracles);
  } catch {
    return { mode: "full", reason: "active snapshot is not coherent" };
  }

  db.exec(`
    CREATE TEMP TABLE delta_ids_oracles (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE delta_ids_printings (id TEXT PRIMARY KEY) WITHOUT ROWID;
  `);
  for (const spec of SPECS) {
    const columns = db.prepare("SELECT name, pk FROM pragma_table_info(?)").all(spec.table) as {
      name: string;
      pk: number;
    }[];
    const key = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
    const sameKey = key.map(({ name }) => `m.${quote(name)}=s.${quote(name)}`).join(" AND ");
    const differs = columns
      .filter((column) => column.pk === 0 && column.name !== "source_snapshot_id")
      .map(({ name }) => ` OR s.${quote(name)} IS NOT m.${quote(name)}`)
      .join("");
    const table = quote(spec.table);
    db.exec(`INSERT OR IGNORE INTO delta_ids_${spec.ids}
      SELECT s.${quote(spec.entity)} FROM staged_catalog.${table} s LEFT JOIN main.${table} m ON ${sameKey}
      WHERE m.${quote(key[0]!.name)} IS NULL${differs}`);
    if (spec.parent) {
      db.exec(`INSERT OR IGNORE INTO delta_ids_${spec.ids}
        SELECT m.${quote(spec.entity)} FROM main.${table} m
        WHERE m.${quote(spec.entity)} IN (SELECT ${quote(spec.parent[1])} FROM staged_catalog.${quote(spec.parent[0])})
          AND NOT EXISTS (SELECT 1 FROM staged_catalog.${table} s WHERE ${sameKey})`);
    }
  }

  const stagedPrintings = scalar(db, "SELECT count(*) FROM staged_catalog.printings");
  const newPrintings = scalar(
    db,
    `SELECT count(*) FROM staged_catalog.printings s
     WHERE NOT EXISTS (SELECT 1 FROM main.printings m WHERE m.printing_id=s.printing_id)`,
  );
  const changedPrintings = scalar(db, "SELECT count(*) FROM delta_ids_printings") - newPrintings;
  const removedPrintings = scalar(
    db,
    `SELECT count(*) FROM main.printings m WHERE m.source_snapshot_id=?
     AND NOT EXISTS (SELECT 1 FROM staged_catalog.printings s WHERE s.printing_id=m.printing_id)`,
    active.id,
  );
  const counts: CatalogDeltaCounts = {
    stagedPrintings,
    newPrintings,
    changedPrintings,
    removedPrintings,
    unchangedPrintings: stagedPrintings - newPrintings - changedPrintings,
    changedOracles: scalar(db, "SELECT count(*) FROM delta_ids_oracles"),
  };
  const stagedOracles = scalar(db, "SELECT count(*) FROM staged_catalog.oracle_cards");
  if (
    newPrintings + changedPrintings + removedPrintings > maxChangedFraction * stagedPrintings ||
    counts.changedOracles > maxChangedFraction * stagedOracles
  ) {
    dropCatalogDelta(main);
    return { mode: "full", reason: "change exceeds the delta threshold", counts };
  }

  // The same restricted views feed the unchanged activation SQL, so a changed row is written exactly as in the full path.
  for (const { table, entity, ids } of SPECS) {
    db.exec(`CREATE TEMP VIEW delta_${table} AS SELECT * FROM staged_catalog.${quote(table)}
      WHERE ${quote(entity)} IN (SELECT id FROM delta_ids_${ids})`);
  }
  return { mode: "delta", counts };
}

/**
 * Rewrites the full-path activation groups to touch only the changed ids and adds the stamp that moves every
 * unchanged row to the new snapshot, so the verified end state equals a full activation. Prices and Commander
 * facts stay whole: both are one new row set per snapshot.
 */
export function deltaActivationGroups<S extends string>(
  groups: ReadonlyArray<[S, string]>,
  snapshotId: string,
): Array<[S, string]> {
  const literal = `'${snapshotId.replaceAll("'", "''")}'`;
  const restricted = new Set(SNAPSHOT_STAMPED.map((stamped) => stamped.step));
  return groups.map(([step, sql]) => {
    if (!restricted.has(step)) return [step, sql];
    const stamps = SNAPSHOT_STAMPED.filter((stamped) => stamped.step === step)
      .map(
        ({ table, entity, ids }) => `
    UPDATE ${table} SET source_snapshot_id=${literal}
      WHERE ${entity} IN (SELECT ${ids === "oracles" ? "oracle_id FROM staged_catalog.oracle_cards" : "printing_id FROM staged_catalog.printings"})
        AND ${entity} NOT IN (SELECT id FROM delta_ids_${ids});`,
      )
      .join("");
    return [step, sql.replace(/staged_catalog\.(\w+)/g, "delta_$1") + stamps];
  });
}

export function dropCatalogDelta(main: DatabaseConnection): void {
  for (const { table } of SPECS) main.sqlite.exec(`DROP VIEW IF EXISTS temp.delta_${table}`);
  main.sqlite.exec("DROP TABLE IF EXISTS temp.delta_ids_oracles; DROP TABLE IF EXISTS temp.delta_ids_printings;");
}

function scalar(db: DatabaseConnection["sqlite"], sql: string, ...params: string[]): number {
  return db
    .prepare(sql)
    .pluck()
    .get(...params) as number;
}
