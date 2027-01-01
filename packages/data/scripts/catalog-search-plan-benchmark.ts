// Query-plan diagnostic over authored rows; this is not a full integrity fixture.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { openDatabase } from "../src/database.js";
import { createCatalogReadView } from "../src/catalog-read-view.js";
import { searchCatalog } from "../src/catalog-search.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";

const parent = fileURLToPath(new URL("../../../.local/search-plan/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
const count = Number(process.env.MTG_PLAN_ROWS ?? 550_000);
assert(Number.isSafeInteger(count) && count >= 100 && count <= 550_000);
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
let connection: ReturnType<typeof openDatabase> | undefined;
try {
  const path = await createMigrationFixture(root, true);
  connection = openDatabase(path);
  const db = connection.sqlite;
  const source = (db.prepare("SELECT id FROM source_snapshots WHERE status='active'").get() as { id: string }).id;
  db.pragma("foreign_keys=OFF");
  db.exec(`CREATE TEMP TABLE authored_numbers AS WITH RECURSIVE numbers(n) AS
    (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<${count}) SELECT n FROM numbers`);
  function expand(table: string, replacements: Record<string, string>, where = "1", templateWhere = "1") {
    const columns = (db.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string }[]).map(row => row.name);
    db.exec(`CREATE TEMP TABLE template AS SELECT * FROM ${quote(table)} WHERE ${templateWhere} LIMIT 1`);
    db.exec(`INSERT INTO ${quote(table)} (${columns.map(quote).join(",")}) SELECT ${columns.map(column =>
      replacements[column] ?? `t.${quote(column)}`).join(",")} FROM authored_numbers CROSS JOIN template t WHERE ${where}`);
    db.exec("DROP TABLE template");
  }
  const oracleId = "printf('authored-oracle-%06d',(n+9)/10)", printingId = "printf('authored-printing-%06d',n)";
  const name = "printf('Authored Catalog Card %06d',(n+9)/10)", normalized = "lower(" + name + ")";
  db.transaction(() => {
    expand("oracle_cards", { oracle_id: oracleId, name, normalized_name: normalized }, "n%10=1");
    expand("oracle_name_aliases", { oracle_id: oracleId, name, normalized_name: normalized }, "n%10=1", "alias_kind='primary'");
    expand("printings", { printing_id: printingId, oracle_id: oracleId, name, collector_number: "CAST(n AS TEXT)" }, "1", "oracle_id IS NOT NULL AND language='en'");
    expand("printing_name_aliases", { printing_id: printingId, name, normalized_name: normalized });
    expand("printing_images", { printing_id: printingId }, "1", "face_index=-1 AND small_uri_state='known'");
  })();
  db.exec("DROP TABLE authored_numbers"); db.pragma("journal_mode=DELETE"); connection.close(); connection = undefined;
  const queries: { sql: string; milliseconds: number; plan: unknown[] }[] = [];
  const base = openDatabase(path, { readonly: true, fileMustExist: true });
  const marked = createCatalogReadView(base.sqlite, [{ generationId: "diagnostic", path, sourceSnapshotIds: [source] }], source);
  connection = marked;
  const markedPrepare = marked.sqlite.prepare.bind(marked.sqlite);
  marked.sqlite.prepare = ((sql: string) => {
    const statement = markedPrepare(sql), all = statement.all.bind(statement);
    statement.all = ((...args: unknown[]) => {
      const started = performance.now(), result = all(...args);
      queries.push({ sql, milliseconds: performance.now() - started, plan: markedPrepare("EXPLAIN QUERY PLAN " + sql).all(...args) });
      return result;
    }) as typeof statement.all;
    return statement;
  }) as typeof marked.sqlite.prepare;
  const matches = searchCatalog(marked, "Authored Catalog Card 000001");
  assert.equal(matches[0]?.canonicalName, "Authored Catalog Card 000001");
  console.log(JSON.stringify({ authoredPrintingRows: count, scope: "query diagnostic only; no complete fact/history closure", matches: matches.length, queries }, null, 2));
} finally { connection?.close(); await rm(root, { recursive: true, force: true }); }
