// Issue #374 authored benchmark. Generates a ManaBox-shaped collection file
// (5,735 rows / 9,843 copies) on the registered-deck facet and measures import
// stages, export and binder deletion. Never opens Every Card.csv, the live
// store, a selected profile or ports 4310/4311.
//
// Run from the repository root:
//   pnpm exec tsx packages/data/scripts/collection-facet-fast-path-benchmark.ts
// Optional: PRINTINGS (default 12000), KEEP=1 to retain the temp root.
//
// D101 declaration before output: owner issue #374; need one authored
// performance measurement; smallest form one ephemeral SQLite fixture under the
// OS temp directory; byte budget 256 MiB; release event removed before exit and
// nothing is retained. The run asserts the actual root size against the budget.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { arch, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { normalizeCatalogName } from "../src/catalog-search.js";
import { runCatalogUserWrite } from "../src/catalog-user-write-context.js";
import { exportCurrentCollectionCsv } from "../src/collection-export.js";
import {
  applyNamedCollectionImport,
  reviewNamedCollectionImport,
} from "../src/collection-store.js";
import { openDatabase } from "../src/database.js";
import { manaboxCollectionCsvModernHeaders, parseManaBoxCollectionCsv } from "../src/manabox-csv.js";
import { prepareNamedCollectionDeletionForCatalogWrite } from "../src/named-collection-deletion-store.js";
import { installNamedCollectionSchema } from "../src/named-collection-schema.js";
import { installRegisteredDeckSchema } from "../src/registered-decks-schema.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";

const ROWS = 5_735;
const COPIES = 9_843;
const PRINTINGS = Number(process.env.PRINTINGS ?? 12_000);
const BYTE_BUDGET = 256 * 1024 * 1024;
assert(Number.isSafeInteger(PRINTINGS) && PRINTINGS >= ROWS * 2, "PRINTINGS must be at least 2x the row count");

const round = (value: number) => Number(value.toFixed(1));
const time = <T>(run: () => T): { value: T; milliseconds: number } => {
  const started = performance.now();
  const value = run();
  return { value, milliseconds: round(performance.now() - started) };
};
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const id = (prefix: string, index: number) => `${prefix}-0000-4000-8000-${String(index).padStart(12, "0")}`;
const root = join(tmpdir(), `ia374-facet-fast-path-${randomUUID()}`);
await mkdir(root, { recursive: true });
const tracked = new Set<ReturnType<typeof openDatabase>>();
function openTracked(path: string, options?: Parameters<typeof openDatabase>[1]) {
  const connection = openDatabase(path, options);
  tracked.add(connection);
  return connection;
}
const directoryBytes = async (path: string): Promise<number> => {
  const { readdir } = await import("node:fs/promises");
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    total += entry.isDirectory() ? await directoryBytes(child) : (await stat(child)).size;
  }
  return total;
};

try {
  const fixtureDirectory = join(root, "fixture");
  await mkdir(fixtureDirectory);
  const catalogPath = await createMigrationFixture(fixtureDirectory);
  const catalog = openTracked(catalogPath);
  const activeSource = (
    catalog.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").get() as { id: string }
  ).id;
  const insertOracle = catalog.sqlite.prepare(
    "INSERT INTO oracle_cards(oracle_id,name,layout,color_identity_json,schema_version,source_snapshot_id) VALUES(?,?,?,?,?,?)",
  );
  const insertOracleAlias = catalog.sqlite.prepare(
    "INSERT INTO oracle_name_aliases(oracle_id,alias_kind,face_index,name,normalized_name,source_snapshot_id) VALUES(?,'primary',-1,?,?,?)",
  );
  const insertPrinting = catalog.sqlite.prepare(
    `INSERT INTO printings(printing_id,oracle_id,oracle_id_state,oracle_id_reason,name,set_code,collector_number,
      language,released_at,released_at_state,released_at_reason,games_json,schema_version,source_snapshot_id)
    VALUES(?,?,'known',NULL,?,?,?,?,'2015-01-01','known',NULL,'["paper"]',1,?)`,
  );
  const insertPrintingAlias = catalog.sqlite.prepare(
    "INSERT INTO printing_name_aliases(printing_id,name,normalized_name,language,source_snapshot_id) VALUES(?,?,?,?,?)",
  );
  const insertFinish = catalog.sqlite.prepare("INSERT INTO printing_finishes(printing_id,finish) VALUES(?,?)");
  const oracleCount = Math.floor(PRINTINGS / 2);
  catalog.sqlite.transaction(() => {
    for (let index = 0; index < oracleCount; index += 1) {
      const oracleId = id("70000000", index + 1);
      const name = `Authored Card ${String(index + 1).padStart(6, "0")}`;
      insertOracle.run(oracleId, name, "normal", "[]", 1, activeSource);
      insertOracleAlias.run(oracleId, name, normalizeCatalogName(name), activeSource);
    }
    for (let index = 0; index < PRINTINGS; index += 1) {
      const printingId = id("80000000", index + 1);
      const oracleIndex = Math.min(oracleCount, Math.floor(index / 2) + 1);
      const name = `Authored Card ${String(oracleIndex).padStart(6, "0")}`;
      const language = ["en", "en", "en", "en", "en", "ja", "de", "fr", "es"][index % 9]!;
      insertPrinting.run(
        printingId,
        id("70000000", oracleIndex),
        name,
        `s${index % 400}`,
        String(index + 1),
        language,
        activeSource,
      );
      insertPrintingAlias.run(printingId, name, normalizeCatalogName(name), language, activeSource);
      insertFinish.run(printingId, "nonfoil");
      if (index % 7 === 0) insertFinish.run(printingId, "foil");
      if (index % 13 === 0) insertFinish.run(printingId, "etched");
    }
  })();
  const imported = catalog.sqlite
    .prepare(
      `SELECT printing_id,oracle_id,name,set_code,collector_number,language FROM printings
      WHERE printing_id LIKE '80000000%' ORDER BY printing_id LIMIT ?`,
    )
    .all(ROWS) as {
    printing_id: string;
    oracle_id: string;
    name: string;
    set_code: string;
    collector_number: string;
    language: string;
  }[];
  assert.equal(imported.length, ROWS, "Generated catalog does not cover the import rows");
  catalog.close();

  const conditions = ["near_mint", "lightly_played", "played", "heavily_played"];
  const lines = [manaboxCollectionCsvModernHeaders.join(",")];
  for (let index = 0; index < ROWS; index += 1) {
    const printing = imported[index]!;
    const quantity = index < 4_108 ? 2 : 1;
    const foil = index % 7 === 0 ? "foil" : index % 13 === 0 ? "etched" : "normal";
    lines.push(
      [
        printing.name,
        printing.set_code,
        "Authored set",
        printing.collector_number,
        foil,
        index % 4 === 0 ? "rare" : "common",
        quantity,
        index + 1,
        printing.printing_id,
        (1 + (index % 20) / 4).toFixed(2),
        "false",
        "false",
        "false",
        conditions[index % conditions.length],
        printing.language,
        index % 50 === 0 ? "true" : "false",
        "USD",
        "2026-11-02T12:00:00Z",
      ].join(","),
    );
  }
  const csv = `${lines.join("\n")}\n`;
  assert.equal(parseManaBoxCollectionCsv(csv).totalQuantity, COPIES);

  const userPath = join(root, "user.sqlite");
  await copyFile(catalogPath, userPath);
  const user = openTracked(userPath);
  user.sqlite.pragma("foreign_keys=ON");
  user.sqlite.pragma("recursive_triggers=ON");
  user.sqlite.transaction(() => {
    if (!user.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_reference_control'").get()) {
      user.sqlite.exec(`CREATE TABLE catalog_reference_control(
        id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');`);
    }
    installNamedCollectionSchema(user.sqlite);
    installRegisteredDeckSchema(user.sqlite);
  })();

  const destination = {
    kind: "new" as const,
    proposedCollectionId: randomUUID(),
    proposedSourceNamespace: `collection-${randomUUID()}`,
    name: "Every Card authored",
  };
  const parse = time(() => parseManaBoxCollectionCsv(csv));
  const preview = time(() =>
    reviewNamedCollectionImport(user, csv, { destination, format: "manabox-collection-csv" }),
  );
  assert.equal(preview.value.preview.summary.matchedRows, ROWS);
  assert.equal(preview.value.preview.summary.matchedQuantity, COPIES);
  const applied = time(() =>
    applyNamedCollectionImport(user, csv, {
      destination,
      destinationReviewFingerprint: preview.value.fingerprint,
      format: "manabox-collection-csv",
    }),
  );
  assert.equal(applied.value.state, "applied");
  assert.equal(applied.value.rows, ROWS);
  assert.equal(applied.value.quantity, COPIES);
  const sourceNamespace = applied.value.sourceNamespace;

  const exported = time(() => exportCurrentCollectionCsv(user, sourceNamespace));
  assert.equal(exported.value.rows, ROWS);
  assert.equal(exported.value.quantity, COPIES);

  const catalogRead = openTracked(userPath, { readonly: true, fileMustExist: true });
  Object.defineProperty(catalogRead, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  const head = user.sqlite
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
    .pluck()
    .get(sourceNamespace) as string;
  const prepared = prepareNamedCollectionDeletionForCatalogWrite(catalogRead, {
    collectionId: destination.proposedCollectionId,
    expectedDisplayName: destination.name,
    expectedActiveSnapshotId: head,
    expectedRelocatedCopies: 0,
    retiredAt: "2026-11-02T12:00:00.000Z",
  });
  const deleted = time(() =>
    user.sqlite
      .transaction(() => runCatalogUserWrite(user, catalogRead, () => prepared.apply(user)))
      .immediate(),
  );
  assert.equal(deleted.value.state, "retired");
  assert.equal(
    user.sqlite.prepare("SELECT 1 FROM named_collections WHERE id=?").get(destination.proposedCollectionId),
    undefined,
  );
  assert.equal(exportCurrentCollectionCsv(user, sourceNamespace).rows, 0);

  const fixtureBytes = await directoryBytes(root);
  assert(fixtureBytes <= BYTE_BUDGET, `Authored fixture exceeded its ${BYTE_BUDGET} byte budget`);
  const report = {
    ticket: "issue #374",
    runtime: `${process.version} ${platform()} ${release()} ${arch()}`,
    fixture: {
      format: "authored ManaBox 4.2.1 CSV on the registered-deck facet",
      rows: ROWS,
      copies: COPIES,
      csvBytes: Buffer.byteLength(csv, "utf8"),
      csvSha256: sha256(csv),
      printings: PRINTINGS,
      rootBytes: fixtureBytes,
    },
    timings: {
      parse: parse.milliseconds,
      preview: preview.milliseconds,
      apply: applied.milliseconds,
      export: exported.milliseconds,
      binderDelete: deleted.milliseconds,
    },
    budgets: { exportUnderMs: 2_000, binderDeleteUnderMs: 1_000, importUnderTenSecondsReportOnly: true },
    assertions: {
      activeExportRows: exported.value.rows,
      deletedBinderCurrentOwnershipRemoved: true,
    },
    d101: {
      owner: "issue #374 Phase 1 collection data",
      need: "one authored import/export/delete performance measurement",
      smallestForm: "one ephemeral SQLite fixture in the OS temp directory",
      byteBudget: BYTE_BUDGET,
      releaseEvent: "removed before process exit; no retained output",
    },
    cleanup: process.env.KEEP === "1" ? `retained authored root: ${root}` : "temp root removed on exit",
  };
  assert(report.timings.export < report.budgets.exportUnderMs, "Export missed its budget");
  assert(report.timings.binderDelete < report.budgets.binderDeleteUnderMs, "Binder delete missed its budget");
  console.log(JSON.stringify(report, null, 2));
} finally {
  for (const connection of tracked) if (connection.sqlite.open) connection.close();
  if (process.env.KEEP !== "1") await rm(root, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
}
