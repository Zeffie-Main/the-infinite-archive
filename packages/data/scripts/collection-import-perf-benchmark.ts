// IA-300 authored import benchmark. Generates a ManaBox-shaped collection file
// (5,735 rows / 9,843 copies) against an isolated, generated catalog and user
// store; never opens Every Card.csv, the live store or a selected profile.
//
// Run from the repository root:
//   pnpm exec tsx packages/data/scripts/collection-import-perf-benchmark.ts
// Optional: PRINTINGS (default 542000), HISTORY (default 10), SAMPLES (default 3).
//
// Every byte lives under the OS temp directory and is deleted before exit.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { arch, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createCatalogReadView } from "../src/catalog-read-view.js";
import { normalizeCatalogName } from "../src/catalog-search.js";
import { type CollectionImportResolution, previewCollectionImport } from "../src/collection-import-preview.js";
import { applyCollectionImport, getCollectionReviewPage } from "../src/collection-store.js";
import { openDatabase } from "../src/database.js";
import { manaboxCollectionCsvModernHeaders, parseManaBoxCollectionCsv } from "../src/manabox-csv.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";

const ROWS = 5_735;
const COPIES = 9_843;
const PRINTINGS = Number(process.env.PRINTINGS ?? 542_000);
const HISTORY = Number(process.env.HISTORY ?? 10);
const SAMPLES = Number(process.env.SAMPLES ?? 3);
assert(Number.isSafeInteger(PRINTINGS) && PRINTINGS >= ROWS * 2, "PRINTINGS must be at least 2x the row count");
assert(Number.isSafeInteger(HISTORY) && HISTORY >= 0, "HISTORY must be a non-negative integer");
assert(Number.isSafeInteger(SAMPLES) && SAMPLES >= 1 && SAMPLES <= 5, "SAMPLES must be 1..5");

const round = (value: number) => Number(value.toFixed(1));
const median = (values: number[]) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]!;
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const time = <T>(run: () => T): { value: T; milliseconds: number } => {
  const started = performance.now();
  const value = run();
  return { value, milliseconds: round(performance.now() - started) };
};
const root = join(tmpdir(), `ia300-import-bench-${randomUUID()}`);
await mkdir(root, { recursive: true });
const tracked = new Set<ReturnType<typeof openDatabase>>();
function openTracked(path: string, options?: Parameters<typeof openDatabase>[1]) {
  const connection = openDatabase(path, options);
  tracked.add(connection);
  return connection;
}
const stages: { stage: string; milliseconds: number }[] = [];
let bytes = 0;
try {
  const setupStarted = performance.now();
  const fixtureDirectory = join(root, "fixture");
  await mkdir(fixtureDirectory);
  const catalogPath = join(root, "catalog.sqlite");
  await copyFile(await createMigrationFixture(fixtureDirectory), catalogPath);
  await rm(fixtureDirectory, { recursive: true, force: true });

  // One active source, one generated printing per row of the ManaBox file, with
  // the finishes and languages those rows request.
  const catalog = openTracked(catalogPath);
  const activeSource = (
    catalog.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").get() as { id: string }
  ).id;
  const id = (prefix: string, index: number) => `${prefix}-0000-4000-8000-${String(index).padStart(12, "0")}`;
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
      insertPrinting.run(printingId, id("70000000", oracleIndex), name, `s${index % 400}`, String(index + 1), language, activeSource);
      insertPrintingAlias.run(printingId, name, normalizeCatalogName(name), language, activeSource);
      insertFinish.run(printingId, "nonfoil");
      if (index % 7 === 0) insertFinish.run(printingId, "foil");
      if (index % 13 === 0) insertFinish.run(printingId, "etched");
    }
  })();
  catalog.close();

  const printings = openTracked(catalogPath, { readonly: true, fileMustExist: true });
  const imported = printings.sqlite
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
  printings.close();
  assert.equal(imported.length, ROWS, "Generated catalog does not cover the import rows");

  // Authored ManaBox 4.2.1 export shape: 4,108 doubled rows + 1,627 single rows,
  // mixed finishes, conditions, languages, prices, dates and proxy flags.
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
        "2026-10-09T12:00:00Z",
      ].join(","),
    );
  }
  const csv = lines.join("\n") + "\n";
  bytes = Buffer.byteLength(csv, "utf8");

  // The user store carries retained import history: each prior import kept its
  // own batch, snapshot and lots, which is what a live binder accumulates.
  const userPath = join(root, "user.sqlite");
  await copyFile(catalogPath, userPath);
  const user = openTracked(userPath);
  const parsed = parseManaBoxCollectionCsv(csv);
  assert.equal(parsed.rows.length, ROWS);
  assert.equal(parsed.totalQuantity, COPIES);
  if (HISTORY > 0) {
    user.sqlite
      .prepare("INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES(?,?,?,?)")
      .run("primary-collection", "import", "2026-01-01", "2026-01-01");
    const insertBatch = user.sqlite.prepare(
      "INSERT INTO import_batches(id,source_namespace,content_sha256,adapter_version,status,created_at,applied_at) VALUES(?,?,?, 'manabox-v3', 'reversed', ?, ?)",
    );
    const insertRow = user.sqlite.prepare(
      "INSERT INTO import_rows(batch_id,row_ordinal,raw_values_json,resolution_state,resolution_json) VALUES(?,?,'{}','matched','{}')",
    );
    const insertLot = user.sqlite.prepare(
      `INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,
        import_batch_id,import_row_ordinal,purchase_price_amount,purchase_price_currency,acquired_at,created_at)
      VALUES(?,?,?, 'nonfoil', 'near_mint', 'en', 1, 'import', 'primary-collection', ?,?, '1.00', 'USD', '2026-01-01', '2026-01-01')`,
    );
    const insertSnapshot = user.sqlite.prepare(
      "INSERT INTO collection_snapshots(id,source_namespace,previous_snapshot_id,import_batch_id,operation,created_at) VALUES(?,?,?,?,'import-replace', '2026-01-01')",
    );
    const insertMember = user.sqlite.prepare(
      "INSERT INTO collection_snapshot_lots(snapshot_id,inventory_lot_id) VALUES(?,?)",
    );
    let previous: string | null = null;
    user.sqlite.transaction(() => {
      for (let history = 0; history < HISTORY; history += 1) {
        const batchId = randomUUID();
        const snapshotId = randomUUID();
        insertBatch.run(batchId, "primary-collection", String(history).padStart(64, "a"), "2026-01-01", "2026-01-01");
        insertSnapshot.run(snapshotId, "primary-collection", previous, batchId);
        for (let index = 0; index < ROWS; index += 1) {
          const printing = imported[index]!;
          insertRow.run(batchId, index + 1);
          const lotId = randomUUID();
          insertLot.run(lotId, printing.oracle_id, printing.printing_id, batchId, index + 1);
          insertMember.run(snapshotId, lotId);
        }
        previous = snapshotId;
      }
    })();
    user.sqlite
      .prepare(
        "INSERT INTO collection_source_heads(source_namespace,active_snapshot_id) VALUES(?,?) ON CONFLICT(source_namespace) DO UPDATE SET active_snapshot_id=excluded.active_snapshot_id",
      )
      .run("primary-collection", previous);
  }
  user.close();
  // Sidecar-free bytes keep the per-sample copies and the exit cleanup plain
  // Windows deletes; each sample reopens in WAL exactly like the application.
  const plain = openTracked(userPath);
  plain.sqlite.pragma("wal_checkpoint(TRUNCATE)");
  plain.sqlite.pragma("journal_mode = DELETE");
  plain.close();
  stages.push({ stage: "setup incl. generated catalog and prior history", milliseconds: round(performance.now() - setupStarted) });

  const parseSamples: number[] = [];
  const jsonSamples: number[] = [];
  const previewSamples: number[] = [];
  const reuseSamples: number[] = [];
  const registrySamples: number[] = [];
  const applySamples: number[] = [];
  const pageSamples: number[] = [];
  let reuseSaved: number[] = [];
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const viewDb = openTracked(userPath, { readonly: true, fileMustExist: true });
    try {
      const view = createCatalogReadView(
        viewDb.sqlite,
        [
          { generationId: "legacy-baseline", path: catalogPath, sourceSnapshotIds: [activeSource] },
          { generationId: "retained-generation", path: catalogPath, sourceSnapshotIds: [activeSource] },
        ],
        activeSource,
        [],
        2,
      );
      const parse = time(() => parseManaBoxCollectionCsv(csv));
      parseSamples.push(parse.milliseconds);
      // One import request carries the CSV as JSON; the browser and Fastify pay
      // this once for preview and once for apply.
      const json = time(() => {
        const body = JSON.stringify({ csv, format: "auto", corrections: [], destination: { kind: "new", name: "Authored" } });
        const parsedBody = JSON.parse(body) as { csv: string };
        assert.equal(parsedBody.csv.length, csv.length);
        return body.length;
      });
      jsonSamples.push(json.milliseconds);
      const resolutions = new Map<string, CollectionImportResolution>();
      const preview = time(() =>
        previewCollectionImport(view, csv, { format: "manabox-collection-csv", resolutions }),
      );
      assert.equal(preview.value.summary.matchedRows, ROWS, JSON.stringify(preview.value.summary));
      assert.equal(preview.value.summary.matchedQuantity, COPIES);
      previewSamples.push(preview.milliseconds);
      const reused = time(() =>
        previewCollectionImport(view, csv, {
          format: "manabox-collection-csv",
          resolutions: new Map(resolutions),
        }),
      );
      assert.equal(reused.value.summary.matchedQuantity, COPIES);
      reuseSamples.push(reused.milliseconds);
      reuseSaved.push(round(preview.milliseconds - reused.milliseconds));
      // What the guarded writer's registry proves for every imported row.
      const registry = time(() => {
        const printingOf = view.sqlite.prepare(
          "SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings WHERE printing_id=?",
        );
        const finishOf = view.sqlite.prepare("SELECT 1 FROM printing_finishes WHERE printing_id=? AND finish=?");
        for (let index = 0; index < ROWS; index += 1) {
          const printing = imported[index]!;
          assert(printingOf.get(printing.printing_id));
          assert(finishOf.get(printing.printing_id, parsed.rows[index]!.value!.finish));
        }
      });
      registrySamples.push(registry.milliseconds);
    } finally {
      viewDb.close();
    }

    // Each measured write starts from the same history so samples stay comparable.
    const samplePath = join(root, `sample-${sample}.sqlite`);
    await copyFile(userPath, samplePath);
    const sampleDb = openTracked(samplePath);
    try {
      const applied = time(() =>
        applyCollectionImport(sampleDb, csv, {
          sourceNamespace: "benchmark-apply",
          format: "manabox-collection-csv",
        }),
      );
      applySamples.push(applied.milliseconds);
      assert.equal(applied.value.state, "applied");
      assert.equal(applied.value.rows, ROWS);
      assert.equal(applied.value.quantity, COPIES);
      const page = time(() => getCollectionReviewPage(sampleDb, "benchmark-apply"));
      pageSamples.push(page.milliseconds);
      assert.equal(page.value.totalLots, ROWS);
      assert.equal(page.value.totalQuantity, COPIES);
      const saved = sampleDb.sqlite
        .prepare(
          `SELECT row.raw_values_json AS raw, lot.printing_id, lot.finish, lot.condition, lot.language, lot.quantity,
            lot.purchase_price_amount, lot.purchase_price_currency, lot.acquired_at, lot.source_namespace, lot.source_kind,
            lot.import_row_ordinal, batch.content_sha256, batch.status
          FROM collection_source_heads head
          JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id
          JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
          JOIN import_rows row ON row.batch_id=lot.import_batch_id AND row.row_ordinal=lot.import_row_ordinal
          JOIN import_batches batch ON batch.id=lot.import_batch_id
          WHERE head.source_namespace='benchmark-apply' ORDER BY lot.import_row_ordinal`,
        )
        .all() as {
        raw: string;
        printing_id: string;
        finish: string;
        condition: string;
        language: string;
        quantity: number;
        purchase_price_amount: string;
        purchase_price_currency: string;
        acquired_at: string;
        source_namespace: string;
        source_kind: string;
        import_row_ordinal: number;
        content_sha256: string;
        status: string;
      }[];
      assert.equal(saved.length, ROWS, "Active snapshot must hold exactly one lot per row");
      saved.forEach((row, index) => {
        const expected = parsed.rows[index]!.value!;
        assert.deepEqual(JSON.parse(row.raw), parsed.rows[index]!.raw);
        assert.equal(row.printing_id, imported[index]!.printing_id);
        assert.equal(row.finish, expected.finish);
        assert.equal(row.condition, expected.condition);
        assert.equal(row.language, expected.language);
        assert.equal(row.quantity, expected.quantity);
        assert.equal(row.purchase_price_amount, expected.purchasePrice);
        assert.equal(row.purchase_price_currency, expected.purchaseCurrency);
        assert.equal(row.acquired_at, expected.addedAt);
        assert.equal(row.source_namespace, "benchmark-apply");
        assert.equal(row.source_kind, "import");
        assert.equal(row.import_row_ordinal, index + 1);
        assert.equal(row.content_sha256, applied.value.contentSha256);
        assert.equal(row.status, "applied");
      });
      const snapshots = sampleDb.sqlite
        .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace='benchmark-apply'")
        .pluck()
        .get() as number;
      const retainedLots = sampleDb.sqlite
        .prepare("SELECT count(*) FROM inventory_lots WHERE source_namespace='benchmark-apply'")
        .pluck()
        .get() as number;
      assert.equal(snapshots, 1);
      assert.equal(retainedLots, ROWS);
      const foreign = time(() => sampleDb.sqlite.pragma("foreign_key_check"));
      assert.deepEqual(foreign.value, []);
      stages.push({
        stage: `sample ${sample + 1}: full foreign_key_check (removed from the import write)`,
        milliseconds: foreign.milliseconds,
      });
    } finally {
      sampleDb.sqlite.pragma("wal_checkpoint(TRUNCATE)");
      sampleDb.sqlite.pragma("journal_mode = DELETE");
      sampleDb.close();
      await rm(samplePath, { force: true });
    }
  }

  const result = {
    ticket: "IA-300 / issue #300",
    runtime: `${process.version} ${platform()} ${release()} ${arch()}`,
    fixture: {
      format: "authored ManaBox 4.2.1 container CSV",
      rows: ROWS,
      copies: COPIES,
      bytes,
      sha256: sha256(csv),
      printings: PRINTINGS,
      priorImports: HISTORY,
      userStoreBytes: (await stat(userPath)).size,
    },
    samples: SAMPLES,
    medians: {
      parse: median(parseSamples),
      requestJson: median(jsonSamples),
      previewSplitView: median(previewSamples),
      previewWithReviewedResolutions: median(reuseSamples),
      resolutionSaved: median(reuseSaved),
      registryLookups: median(registrySamples),
      apply: median(applySamples),
      postApplyPage: median(pageSamples),
    },
    raw: { parseSamples, jsonSamples, previewSamples, reuseSamples, registrySamples, applySamples, pageSamples },
    stages,
    method:
      "Serial samples on one authored temp store; preview through the production-shaped 2-component split read view; apply is the shared collection write on a fresh copy of the same history store into a new empty binder; medians of the sample count.",
    cleanup: "temp root removed on exit",
  };
  console.log(
    [
      "",
      `IA-300 authored import: ${ROWS.toLocaleString()} rows / ${COPIES.toLocaleString()} copies / ${bytes.toLocaleString()} bytes`,
      `Runtime: ${result.runtime}`,
      `Catalog: ${PRINTINGS.toLocaleString()} printings; prior imports: ${HISTORY}; user store: ${(result.fixture.userStoreBytes / 1024 / 1024).toFixed(1)} MiB`,
      `Medians of ${SAMPLES} (ms):`,
      ...Object.entries(result.medians).map(([stage, milliseconds]) => `  ${stage.padEnd(40)} ${String(milliseconds).padStart(8)}`),
      ...stages.map(
        ({ stage, milliseconds }) => `  ${stage.padEnd(40)} ${String(milliseconds).padStart(8)} (setup/estimate)`,
      ),
      "",
    ].join("\n"),
  );
  console.log(JSON.stringify(result, null, 2));
  assert.equal(sha256(csv), result.fixture.sha256);
} finally {
  for (const connection of tracked) if (connection.sqlite.open) connection.close();
  if (process.env.KEEP !== "1") {
    await rm(root, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
  } else {
    console.error("Retained authored benchmark root:", root);
  }
}
