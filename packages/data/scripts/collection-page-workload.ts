// Authored synthetic collection workload for the split-catalog binder page (#1603). Test/benchmark only.
import { join } from "node:path";
import type { DatabaseConnection } from "../src/database.js";
import { createApplicationReaderFixture } from "./catalog-application-reader-fixture.js";

export const workloadNamespace = "workload-collection";

/**
 * One lot per extra printing (every 7th printing is also held in a second lot), mixed finishes and
 * quantities, in a snapshot of its own. The extra printings come from createMigrationFixture's generator.
 */
function configureWorkloadLots(connection: DatabaseConnection) {
  connection.sqlite.exec(`
    INSERT INTO collection_sources VALUES ('${workloadNamespace}','import','2026-09-28','2026-09-28');
    INSERT INTO collection_snapshots VALUES ('workload-snapshot','${workloadNamespace}',NULL,NULL,'manual-edit','2026-09-28');
    INSERT INTO collection_source_heads VALUES ('${workloadNamespace}','workload-snapshot');`);
  const printings = connection.sqlite.prepare("SELECT printing_id AS id, oracle_id FROM printings WHERE collector_number LIKE 'ia83-%' ORDER BY printing_id")
    .all() as { id: string; oracle_id: string }[];
  const insert = connection.sqlite.prepare(`INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,
    source_kind,source_namespace,created_at) VALUES (?,?,?,?,'near-mint','en',?,'manual',?,'2026-09-28')`);
  const member = connection.sqlite.prepare("INSERT INTO collection_snapshot_lots VALUES ('workload-snapshot',?)");
  connection.sqlite.transaction(() => {
    printings.forEach((printing, index) => {
      for (let copy = 0; copy < (index % 7 === 0 ? 2 : 1); copy++) {
        const id = `70000000-0000-4000-8000-${String(index * 2 + copy).padStart(12, "0")}`;
        insert.run(id, printing.oracle_id, printing.id, index % 3 === 0 ? "foil" : "nonfoil", (index % 5) + 1, workloadNamespace);
        member.run(id);
      }
    });
  })();
}

/** `distinct` printings, each held in at least one lot, in an activated split store. */
export const createWorkloadFixture = (root: string, distinct: number) =>
  createApplicationReaderFixture(join(root, `workload-${distinct}`), false, configureWorkloadLots, distinct);

const heldPrintingIds = `SELECT lot.printing_id FROM collection_snapshot_lots member
    JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
    WHERE member.snapshot_id=@snapshot AND lot.printing_id IS NOT NULL`;

/** The pre-#1603 page statement: a materialized held_printings CTE shadows the indexed temp table of that name. */
function heldPrintingsPageSql(sql: string) {
  if (!sql.includes("selected_lots AS MATERIALIZED") || !sql.includes("JOIN held_printings printing")) return undefined;
  return sql.replace("WITH held_oracles", `WITH held_printings AS MATERIALIZED (SELECT * FROM printings WHERE printing_id IN (${heldPrintingIds})), held_oracles`);
}

/** A connection whose page statement reads held_printings again, as before #1603; `rewrites` counts rewritten statements. */
export function withHeldPrintingsPageJoin(connection: DatabaseConnection, rewrites = { count: 0 }): DatabaseConnection {
  const sqlite = new Proxy(connection.sqlite, {
    get(target, property) {
      if (property === "prepare")
        return (sql: string) => {
          const old = heldPrintingsPageSql(sql);
          if (old) rewrites.count++;
          return target.prepare(old ?? sql);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const wrapped = { ...connection, sqlite };
  Object.defineProperty(wrapped, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  return wrapped;
}
