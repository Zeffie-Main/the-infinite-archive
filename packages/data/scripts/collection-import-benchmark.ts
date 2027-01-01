// IA-145 investigation: authored, generated ManaBox 4.2.1-shaped CSV only
// (5,735 rows / 9,843 copies, ~988 KiB). Never opens a selected/private store,
// Every Card.csv or Every_Card_2.csv; every store lives under os.tmpdir().
//
// Run from the repository root in PowerShell:
//   $env:SQLITE_USE_URI="1"; pnpm exec tsx packages/data/scripts/collection-import-benchmark.ts
//
// Pinned observed environment: Node.js v24.21.0, pnpm 11.19.0, better-sqlite3
// 12.6.2, Windows x64. Versions are also printed in the JSON output.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { buildApp } from "../../../apps/api/src/app.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import {
  openProductionCompositionReadStore,
  openProductionCompositionWriteStore,
} from "../src/catalog-production-composition-read-store.js";
import { prepareCollectionUserWrite } from "../src/catalog-user-writes.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import { createProductionMappingResolver } from "../src/catalog-production-mapping.js";
import type { Requirement } from "../src/catalog-dependency-inventory.js";
import { normalizeCatalogName } from "../src/catalog-search.js";
import { parseGenericCollectionCsv } from "../src/collection-csv.js";
import { previewCollectionImport } from "../src/collection-import-preview.js";
import { openDatabase } from "../src/database.js";
import {
  manaboxCollectionCsvModernHeaders,
  parseManaBoxCollectionCsv,
} from "../src/manabox-csv.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { assertSavedImportRows, selectSavedImportRows } from "./collection-import-benchmark-saved-rows.js";
import {
  activateInitialProductionComposition,
  readProductionApplicationHandle,
} from "./catalog-production-application.js";
import { upgradeNamedCollectionsSchema } from "../src/named-collection-upgrade.js";

assert.equal(process.argv.length, 2, "Authored offline fixture; no input paths accepted");
assert.equal(process.env.SQLITE_USE_URI, "1", "Set SQLITE_USE_URI=1 before launching the benchmark");
const root = await mkdtemp(join(tmpdir(), "ia145-import-bench-"));
const ROWS = 5735,
  COPIES = 9843;
const command =
  '$env:SQLITE_USE_URI="1"; pnpm exec tsx packages/data/scripts/collection-import-benchmark.ts';
const operations: object[] = [];
const hash = (value: unknown) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
const round = (value: number) => Number(value.toFixed(3));
const runtimeDb = new Database(":memory:");
const sqliteVersion = runtimeDb.prepare("SELECT sqlite_version() version").get();
runtimeDb.close();
const driverVersion = (
  createRequire(import.meta.url)("better-sqlite3/package.json") as { version: string }
).version;
const report = {
  node: process.version,
  sqlite: sqliteVersion,
  driver: `better-sqlite3 ${driverVersion}`,
  os: `${platform()} ${release()} ${arch()}`,
  command,
  fixture: {
    format: "manabox-collection-csv (modern 18-column)",
    rows: ROWS,
    copies: COPIES,
    bytes: 0,
    sha256: "",
  },
  privateInputUsed: false,
  root,
  method:
    "Serial single samples; Fastify inject includes serialization, excludes network/browser; setup/cold validation excluded from warm route times",
  operations,
};

for (const scale of ["small", "scaled"] as const) {
  const directory = join(root, scale);
  await mkdir(directory);
  const setupStarted = performance.now();
  const path = await createMigrationFixture(directory, true);
  const combined = openDatabase(path);
  if (scale === "scaled") seedScale(combined.sqlite);
  await createVerifiedBackup(combined, join(directory, "verified.sqlite"));
  combined.close();
  const converted = join(directory, "converted"),
    destination = join(directory, "store");
  await convertVerifiedCatalogBackup({
    verifiedBackupPath: join(directory, "verified.sqlite"),
    destinationDirectory: converted,
  });
  await initializeProductionCatalogStore({
    conversionDirectory: converted,
    destinationDirectory: destination,
    composition: true,
    evidenceLayout: "legacy",
  });
  const checkpoint = join(destination, "initialization.json");
  const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
  await activateInitialProductionComposition(handle);
  // IA-145 measures the named-collection route; the authored fixture has no named
  // metadata facet, so install it with the repo's own owned-copy upgrade.
  {
    const userDb = new Database(handle.userPath, { fileMustExist: true });
    try {
      const upgraded = upgradeNamedCollectionsSchema(userDb, handle.controls);
      handle.controls = upgraded.controls;
    } finally {
      userDb.close();
    }
  }
  let stages: { stage: string; milliseconds: number }[] = [];
  const options = {
    ...handle,
    onPerformanceStage(stage: string, milliseconds: number) {
      stages.push({ stage, milliseconds: round(milliseconds) });
    },
  };
  const reader = await openProductionCompositionReadStore(options);
  const writer = openProductionCompositionWriteStore(options);
  const user = new Database(handle.userPath, { readonly: true, fileMustExist: true });
  const cold = await reader.acquire();
  const printings = cold.connection.sqlite
    .prepare(`SELECT p.printing_id,p.oracle_id,p.name,p.set_code,p.collector_number,p.language
    FROM printings p WHERE p.oracle_id IS NOT NULL AND EXISTS(SELECT 1 FROM printing_finishes f WHERE f.printing_id=p.printing_id AND f.finish='nonfoil')
    ORDER BY p.printing_id`)
    .all() as Printing[];
  const imported =
    scale === "scaled" ? printings.filter((row) => row.printing_id.startsWith("80000000")).slice(0, ROWS) : printings;
  assert(imported.length > 0);
  operations.push({
    scale,
    operation: "setup-and-cold-validation",
    milliseconds: round(performance.now() - setupStarted),
    catalogPrintings: printings.length,
    distinctImportedPrintings: imported.length,
    stages,
  });
  cold.release();
  if (scale === "scaled") {
    const cache = createLegacyCatalogCache(handle.legacy);
    const proof = await cache.acquire(handle.legacy.identity);
    const resolver = createProductionMappingResolver({
      components: [{ kind: "legacy", generationId: "legacy-baseline", receipt: handle.legacy, lease: proof }],
      currentGenerationId: "legacy-baseline",
      historicalFallbackOrder: [],
    });
    try {
      const keys: Pick<Requirement, "family" | "key">[] = [
        ...[...new Set(imported.map((p) => p.oracle_id))].map((oracleId) => ({
          family: "oracle" as const,
          key: [oracleId],
        })),
        ...imported.flatMap((p) => [
          { family: "printing" as const, key: [p.printing_id] },
          { family: "printing-oracle" as const, key: [p.printing_id, p.oracle_id] },
        ]),
        ...imported.map((p) => ({ family: "finish" as const, key: [p.printing_id, "nonfoil"] })),
      ];
      for (let sample = 0; sample < 3; sample++) {
        let started = performance.now();
        const single = keys.flatMap((key) => resolver.resolve([key]));
        const singleMilliseconds = round(performance.now() - started);
        started = performance.now();
        const batched = [];
        for (let offset = 0; offset < keys.length; offset += 100)
          batched.push(...resolver.resolve(keys.slice(offset, offset + 100)));
        const batchMilliseconds = round(performance.now() - started);
        assert.deepEqual(batched, single, "Batching must prove every identical key/provenance in order");
        operations.push({
          scale,
          operation: "mapping-granularity",
          sample,
          keys: keys.length,
          singleMilliseconds,
          batchMilliseconds,
          singleCalls: keys.length,
          batchCalls: Math.ceil(keys.length / 100),
          proofSha256: hash(single),
          nativeLeasesHeld: true,
        });
      }
    } finally {
      resolver.close();
      proof.release();
      cache.close();
    }
  }
  const app = await buildApp({
    catalogReadStore: reader,
    catalogWriteStore: writer,
    serveWeb: false,
    imageCacheDirectory: false,
  });
  try {
    const token = (await app.inject({ url: "/api/health" })).json().writeToken;
    const headers = {
      origin: "http://127.0.0.1:4310",
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    };
    const otherSource = hash(
      user.prepare("SELECT * FROM collection_source_heads WHERE source_namespace='fixture'").all(),
    );
    const componentHash = await sha256File(handle.legacy.identity.path);
    const state = () =>
      hash(
        [
          "import_batches",
          "import_rows",
          "inventory_lots",
          "collection_sources",
          "collection_snapshots",
          "collection_snapshot_lots",
          "collection_source_heads",
          "catalog_dependency_sets",
          "catalog_dependency_mappings",
          "catalog_activation_control",
          "catalog_reference_control",
        ].map((table) => user.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
      );
    async function route(label: string, endpoint: string, payload: object, status = 200) {
      stages = [];
      const started = performance.now();
      const response = await app.inject({
        method: "POST",
        url: "/api/collection/import/" + endpoint,
        headers,
        payload,
      });
      const milliseconds = round(performance.now() - started);
      assert.equal(response.statusCode, status, response.body);
      assert.equal(response.headers["cache-control"], "no-store");
      operations.push({
        scale,
        operation: label,
        milliseconds,
        stages: [...stages],
        responseSha256: hash(response.body),
      });
      return response.json();
    }
    for (const format of ["generic-collection-csv", "manabox-collection-csv"] as const) {
      const csv = makeCsv(imported, format);
      await writeFile(join(directory, format + ".csv"), csv, { flag: "wx" });
      const beforePreview = state();
      const lease = await reader.acquire();
      try {
        let started = performance.now();
        const parsed =
          format === "generic-collection-csv" ? parseGenericCollectionCsv(csv) : parseManaBoxCollectionCsv(csv);
        operations.push({ scale, format, operation: "parse-only", milliseconds: round(performance.now() - started) });
        assert.equal(parsed.rows.length, ROWS);
        started = performance.now();
        const preview = previewCollectionImport(lease.connection, csv, { format });
        operations.push({
          scale,
          format,
          operation: "resolve-preview",
          milliseconds: round(performance.now() - started),
          summary: preview.summary,
          previewSha256: hash(preview),
          csvSha256: hash(csv),
        });
        assert.equal(preview.state, "ready");
        assert.equal(preview.summary.matchedRows, ROWS);
        assert.equal(preview.summary.matchedQuantity, COPIES);
        started = performance.now();
        prepareCollectionUserWrite(lease.connection, csv, { sourceNamespace: "primary-collection", format });
        operations.push({ scale, format, operation: "prepare-plan", milliseconds: round(performance.now() - started) });
        assert.equal(state(), beforePreview, "Preview and plan must not write");
      } finally {
        lease.release();
      }
      const reviewed = await route(format + "-preview", "preview", { csv, format });
      assert.equal(reviewed.summary.matchedRows, ROWS);
      assert.equal(reviewed.summary.matchedQuantity, COPIES);
      const applied = await route(format + "-apply", "apply", { csv, format, ...reviewed });
      assert.equal(applied.state, "applied");
      verifySaved(csv, format, applied.snapshotId, COPIES);
      const initialHistory = historyHash(applied.snapshotId);
      const again = await route(format + "-repeat-preview", "preview", { csv, format });
      const reapply = await route(format + "-reapply", "apply", { csv, format, ...again });
      assert.equal(reapply.state, "applied");
      assert.notEqual(reapply.snapshotId, applied.snapshotId);
      assert.equal(reapply.quantity, COPIES);
      const changedCsv = makeCsv(imported, format, true);
      const changedReview = await route(format + "-replacement-preview", "preview", { csv: changedCsv, format });
      const changed = await route(format + "-replacement", "apply", { csv: changedCsv, format, ...changedReview });
      assert.equal(changed.state, "applied");
      assert.equal(changed.quantity, COPIES + 1);
      assert.equal(
        historyHash(applied.snapshotId),
        initialHistory,
        "Original rows/lots and membership survive replacement",
      );
      const afterReplacement = state();
      await route(format + "-stale-refusal", "apply", { csv, format, ...again }, 409);
      assert.equal(state(), afterReplacement);
    }
    // Explicit printing correction creates a warning and changes only the reviewed hash.
    const p = imported[0]!;
    const warningCsv = `quantity,name,scryfall_id,finish\n2,${p.name},90000000-0000-4000-8000-000000000001,nonfoil\n`;
    const corrections = [{ rowNumber: 2, printingId: p.printing_id }];
    const warning = await route("warning-preview", "preview", { csv: warningCsv, corrections });
    assert.equal(warning.state, "needs-review");
    assert(warning.issues.some((issue: { code: string }) => issue.code === "explicit-printing-correction"));
    const beforeWarning = state();
    await route("warning-refusal", "apply", { csv: warningCsv, corrections, ...warning }, 422);
    assert.equal(state(), beforeWarning);
    const acknowledged = await route("warning-acknowledged", "apply", {
      csv: warningCsv,
      corrections,
      ...warning,
      acknowledgeWarnings: true,
    });
    assert.equal(acknowledged.quantity, 2);
    assert.notEqual(acknowledged.contentSha256, acknowledged.sourceContentSha256);
    if (scale === "scaled") {
      // IA-145: medians of 3 for the real named-collection import route, using the
      // same authored 5,735-row / 9,843-copy ManaBox file. Every store is the temp fixture.
      const namedFile = makeCsv(imported, "manabox-collection-csv");
      report.fixture.bytes = Buffer.byteLength(namedFile, "utf8");
      report.fixture.sha256 = hash(namedFile);
      const parseSamples: { generic: number; manabox: number }[] = [];
      for (let sample = 0; sample < 3; sample++) {
        let started = performance.now();
        const generic = parseGenericCollectionCsv(namedFile);
        const genericMilliseconds = round(performance.now() - started);
        started = performance.now();
        const parsed = parseManaBoxCollectionCsv(namedFile);
        const manaboxMilliseconds = round(performance.now() - started);
        assert.equal(generic.rows.length, ROWS);
        assert.equal(parsed.rows.length, ROWS);
        assert.equal(parsed.totalQuantity, COPIES);
        parseSamples.push({ generic: genericMilliseconds, manabox: manaboxMilliseconds });
      }
      const previewSamples: number[] = [];
      for (let sample = 0; sample < 3; sample++) {
        const lease = await reader.acquire();
        try {
          const started = performance.now();
          const preview = previewCollectionImport(lease.connection, namedFile, {
            format: "manabox-collection-csv",
          });
          previewSamples.push(round(performance.now() - started));
          assert.equal(preview.summary.sourceRows, ROWS);
          assert.equal(preview.summary.matchedRows, ROWS);
          assert.equal(preview.summary.matchedQuantity, COPIES);
          assert.equal(preview.state, "ready");
        } finally {
          lease.release();
        }
      }
      async function namedRoute(endpoint: "preview" | "apply", payload: object) {
        stages = [];
        const started = performance.now();
        const response = await app.inject({
          method: "POST",
          url: `/api/collection/named/import/${endpoint}`,
          headers,
          payload,
        });
        const milliseconds = round(performance.now() - started);
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.headers["cache-control"], "no-store");
        return { milliseconds, body: response.json() as Record<string, any>, stages: [...stages] };
      }
      const namedApplyPayload = (review: Record<string, any>) => ({
        csv: namedFile,
        format: "auto",
        contentSha256: review.preview.contentSha256,
        sourceContentSha256: review.preview.sourceContentSha256,
        destinationReviewFingerprint: review.destinationReviewFingerprint,
        expectedActiveSnapshotId: review.expectedActiveSnapshotId,
        expectedCatalogReview: review.expectedCatalogReview,
        destination: review.destination,
        acknowledgeWarnings: false,
        corrections: [],
      });
      const stageMilliseconds = (events: { stage: string; milliseconds: number }[], stage: string) => {
        const found = events.filter((event) => event.stage === stage);
        assert.equal(found.length, 1, `Expected exactly one ${stage} stage`);
        return found[0]!.milliseconds;
      };
      const applyWriteStages = (events: { stage: string; milliseconds: number }[]) => ({
        "write-reference-pins": stageMilliseconds(events, "write-reference-pins"),
        "write-mapping-resolver": stageMilliseconds(events, "write-mapping-resolver"),
        "write-preparation": stageMilliseconds(events, "write-preparation"),
        "write-postcheck": stageMilliseconds(events, "write-postcheck"),
        "write-transaction": stageMilliseconds(events, "write-transaction"),
      });
      const namedSamples: {
        previewRequest: number;
        apply: number;
        prepare: number;
        write: ReturnType<typeof applyWriteStages>;
      }[] = [];
      for (let sample = 0; sample < 3; sample++) {
        const destinationName = `IA-145 stage sample ${sample + 1}`;
        const reviewed = await namedRoute("preview", {
          csv: namedFile,
          format: "auto",
          destination: { kind: "new", name: destinationName },
        });
        assert.equal(reviewed.body.preview.state, "ready");
        assert.equal(reviewed.body.preview.summary.matchedRows, ROWS);
        assert.equal(reviewed.body.preview.summary.matchedQuantity, COPIES);
        const applied = await namedRoute("apply", namedApplyPayload(reviewed.body));
        assert.equal(applied.body.state, "applied");
        assert.equal(applied.body.rows, ROWS);
        assert.equal(applied.body.quantity, COPIES);
        assert.equal(typeof applied.body.collectionId, "string");
        const write = applyWriteStages(applied.stages);
        namedSamples.push({
          previewRequest: reviewed.milliseconds,
          apply: applied.milliseconds,
          prepare: round(applied.milliseconds - write["write-preparation"] - write["write-transaction"]),
          write,
        });
      }
      const foreignKeyDb = new Database(handle.userPath, { readonly: true, fileMustExist: true });
      const foreignKeySamples: number[] = [];
      try {
        for (let sample = 0; sample < 3; sample++) {
          const started = performance.now();
          assert.deepEqual(foreignKeyDb.pragma("foreign_key_check"), []);
          foreignKeySamples.push(round(performance.now() - started));
        }
      } finally {
        foreignKeyDb.close();
      }
      const median = (values: number[]) => {
        const sorted = [...values].sort((left, right) => left - right);
        return sorted[Math.floor(sorted.length / 2)]!;
      };
      const parseGeneric = median(parseSamples.map((sample) => sample.generic));
      const parseManaBox = median(parseSamples.map((sample) => sample.manabox));
      const parse = median(parseSamples.map((sample) => round(sample.generic + sample.manabox)));
      const previewDirect = median(previewSamples);
      const previewRequest = median(namedSamples.map((sample) => sample.previewRequest));
      const apply = median(namedSamples.map((sample) => sample.apply));
      const writeStages = {
        "write-reference-pins": median(namedSamples.map((sample) => sample.write["write-reference-pins"])),
        "write-mapping-resolver": median(namedSamples.map((sample) => sample.write["write-mapping-resolver"])),
        "write-preparation": median(namedSamples.map((sample) => sample.write["write-preparation"])),
        "write-postcheck": median(namedSamples.map((sample) => sample.write["write-postcheck"])),
        "write-transaction": median(namedSamples.map((sample) => sample.write["write-transaction"])),
      };
      const applyPrepare = median(namedSamples.map((sample) => sample.prepare));
      const foreignKeyCheck = median(foreignKeySamples);
      const requirementResolution = round(Math.max(0, previewDirect - parse));
      const flowMilliseconds = round(previewRequest + apply);
      const share = (milliseconds: number) => Number(((milliseconds / flowMilliseconds) * 100).toFixed(1));
      const previewSubStages = [
        { stage: "parse (format sniff + ManaBox parse)", milliseconds: parse },
        { stage: "requirement resolution + assembly (derived = preview - parse)", milliseconds: requirementResolution },
      ];
      const applySubStages = [
        { stage: "apply prepare incl. second preview + registry (derived)", milliseconds: applyPrepare },
        { stage: "write-preparation (reference pins + resolver + preparation)", milliseconds: writeStages["write-preparation"] },
        { stage: "write-transaction", milliseconds: writeStages["write-transaction"] },
        { stage: "foreign_key_check (isolated estimate)", milliseconds: foreignKeyCheck },
      ];
      const largest = (values: { stage: string; milliseconds: number }[]) =>
        [...values].sort((left, right) => right.milliseconds - left.milliseconds)[0]!;
      const dominantTopLevel = previewRequest >= apply ? "preview request" : "apply request";
      const medians = {
        parse,
        parseGeneric,
        parseManaBox,
        requirementResolution,
        previewDirect,
        previewRequest,
        apply,
        applyPrepare,
        foreignKeyCheck,
        ...writeStages,
      };
      const sharesPercent = Object.fromEntries(
        Object.entries(medians).map(([stage, milliseconds]) => [stage, share(milliseconds as number)]),
      );
      const ia145 = {
        scale,
        operation: "ia145-named-import-stage-medians",
        samples: 3,
        fixture: { ...report.fixture },
        flowMilliseconds,
        medians,
        sharesPercent,
        dominantTopLevel,
        dominantPreviewSubStage: largest(previewSubStages),
        dominantApplySubStage: largest(applySubStages),
        previewSubStages,
        applySubStages,
        rawSamples: { parseSamples, previewSamples, namedSamples, foreignKeySamples },
        derived: {
          requirementResolution: "previewDirect - parse",
          applyPrepare: "apply - write-preparation - write-transaction",
        },
        notes: [
          "The app path uses openProductionCompositionWriteStore, not scripts/catalog-activation-coordinator.ts; there is no validateSet/currentReferencePins call and only one foreign_key_check (inside collection-store apply).",
          "write-reference-pins, write-mapping-resolver, write-preparation, write-postcheck and write-transaction come from the existing onPerformanceStage hook; write-postcheck is inside write-transaction.",
          "The apply insert loop and the in-transaction foreign_key_check are not independently hookable without editing source, so write-transaction is reported whole and the FK row is an isolated pragma estimate on the same store.",
          "Preview request and apply request include Fastify inject serialization; browser file reading, upload and UI refresh are measured separately by Main.",
        ],
      };
      operations.push(ia145);
      console.log(
        [
          "",
          `IA-145 authored ManaBox fixture: ${ROWS} rows / ${COPIES} copies / ${report.fixture.bytes} bytes (${(
            report.fixture.bytes / 1024
          ).toFixed(1)} KiB)`,
          `Node ${process.version}; ${report.driver}; SQLite ${JSON.stringify(sqliteVersion)}; ${report.os}`,
          `Command: ${command}`,
          "Stage medians of 3 (share is of preview request + apply request):",
          ...previewSubStages.map(
            ({ stage, milliseconds }) =>
              `  preview: ${stage.padEnd(66)} ${String(milliseconds).padStart(9)} ms  ${share(milliseconds)
                .toFixed(1)
                .padStart(5)}%`,
          ),
          `  preview request (HTTP, whole)${" ".repeat(41)} ${String(previewRequest).padStart(9)} ms  ${share(previewRequest)
            .toFixed(1)
            .padStart(5)}%`,
          `  apply request (HTTP, whole)${" ".repeat(43)} ${String(apply).padStart(9)} ms  ${share(apply)
            .toFixed(1)
            .padStart(5)}%`,
          ...applySubStages.map(
            ({ stage, milliseconds }) =>
              `    apply: ${stage.padEnd(64)} ${String(milliseconds).padStart(9)} ms  ${share(milliseconds)
                .toFixed(1)
                .padStart(5)}%`,
          ),
          `  flow total (preview request + apply request): ${flowMilliseconds} ms`,
          `  dominant top-level stage: ${dominantTopLevel}`,
          `  dominant preview sub-stage: ${largest(previewSubStages).stage}`,
          `  dominant apply sub-stage: ${largest(applySubStages).stage}`,
          "",
        ].join("\n"),
      );
    }
    assert.equal(
      otherSource,
      hash(user.prepare("SELECT * FROM collection_source_heads WHERE source_namespace='fixture'").all()),
    );
    assert.deepEqual(user.pragma("foreign_key_check"), []);
    assert.equal(await sha256File(handle.legacy.identity.path), componentHash, "Readonly catalog bytes unchanged");
    operations.push({
      scale,
      operation: "correctness",
      rows: ROWS,
      copies: COPIES,
      replacementCopies: COPIES + 1,
      identicalReapplyAdds: true,
      historyPreserved: true,
      warningReview: true,
      otherSourceUnchanged: true,
      catalogUnchanged: true,
      foreignKeys: true,
    });

    function historyHash(snapshotId: string) {
      return hash(
        user
          .prepare(`SELECT row.*,lot.*,member.snapshot_id FROM collection_snapshot_lots member
        JOIN inventory_lots lot ON lot.id=member.inventory_lot_id JOIN import_rows row ON row.batch_id=lot.import_batch_id AND row.row_ordinal=lot.import_row_ordinal
        WHERE member.snapshot_id=? ORDER BY row.row_ordinal`)
          .all(snapshotId),
      );
    }
    function verifySaved(
      csv: string,
      format: "generic-collection-csv" | "manabox-collection-csv",
      snapshotId: string,
      quantity: number,
    ) {
      const parsed =
        format === "generic-collection-csv" ? parseGenericCollectionCsv(csv) : parseManaBoxCollectionCsv(csv);
      // The applied snapshot carries older binder lots too; check only this batch.
      const saved = selectSavedImportRows(user, snapshotId);
      assertSavedImportRows(saved, parsed, imported, ROWS, quantity);
      operations.push({
        scale,
        format,
        operation: "saved-row-verification",
        rows: saved.length,
        quantity,
        semanticSha256: hash(saved),
      });
    }
  } finally {
    await app.close();
    user.close();
    writer.close();
    reader.close();
  }
  await writeFile(join(root, "progress.json"), JSON.stringify(report, null, 2));
}
await writeFile(join(root, "report.json"), JSON.stringify(report, null, 2), { flag: "wx" });
console.log(JSON.stringify(report, null, 2));
// The catalog file guard seals authored fixture files; leave the temp root to the OS.
console.log("IA-145 authored temp fixture root:", root);

interface Printing {
  printing_id: string;
  oracle_id: string;
  name: string;
  set_code: string;
  collector_number: string;
  language: string;
}
function makeCsv(printings: Printing[], format: string, changed = false) {
  const manaBox = format === "manabox-collection-csv";
  const lines = [
    manaBox
      ? manaboxCollectionCsvModernHeaders.join(",")
      : "quantity,name,scryfall_id,set_code,collector_number,finish,condition,language",
  ];
  for (let index = 0; index < ROWS; index++) {
    const p = printings[index % printings.length]!,
      // 4,108 doubled rows + 1,627 single rows = 9,843 copies.
      quantity = index === 0 && changed ? 3 : index < 4108 ? 2 : 1;
    lines.push(
      manaBox
        ? [
            p.name,
            p.set_code,
            "Authored fixture set",
            p.collector_number,
            "normal",
            "common",
            quantity,
            index + 1,
            p.printing_id,
            "1.5000",
            "false",
            "false",
            "false",
            "near_mint",
            p.language,
            "false",
            "USD",
            "2026-10-09T12:00:00Z",
          ].join(",")
        : [quantity, p.name, p.printing_id, p.set_code, p.collector_number, "nonfoil", "near_mint", p.language].join(
            ",",
          ),
    );
  }
  return lines.join("\n") + "\n";
}
function seedScale(db: Database.Database) {
  // 6,000 Oracle identities / 12,000 printings; 5,735 distinct imported printings.
  const oracle = db.prepare("SELECT * FROM oracle_cards LIMIT 1").get() as Record<string, unknown>;
  const printing = db.prepare("SELECT * FROM printings WHERE oracle_id IS NOT NULL LIMIT 1").get() as Record<
    string,
    unknown
  >;
  const insert = (table: string, row: Record<string, unknown>) =>
    db.prepare(
      `INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${Object.keys(row)
        .map(() => "?")
        .join(",")})`,
    );
  const putOracle = insert("oracle_cards", oracle),
    putPrinting = insert("printings", printing);
  const alias = db.prepare(
    "INSERT INTO oracle_name_aliases(oracle_id,alias_kind,face_index,name,normalized_name,source_snapshot_id) VALUES(?,'primary',-1,?,?,?)",
  );
  const finish = db.prepare("INSERT INTO printing_finishes(printing_id,finish) VALUES(?,'nonfoil')");
  const id = (prefix: string, index: number) => `${prefix}-0000-4000-8000-${String(index).padStart(12, "0")}`;
  db.transaction(() => {
    for (let index = 1; index <= 6000; index++) {
      const name = `Batch Fixture ${String(index).padStart(5, "0")}`,
        oracleId = id("70000000", index);
      putOracle.run(...Object.values({ ...oracle, oracle_id: oracleId, name }));
      alias.run(oracleId, name, normalizeCatalogName(name), oracle.source_snapshot_id);
    }
    for (let index = 1; index <= 12000; index++) {
      const oracleIndex = ((index - 1) % 6000) + 1,
        printingId = id("80000000", index);
      putPrinting.run(
        ...Object.values({
          ...printing,
          printing_id: printingId,
          oracle_id: id("70000000", oracleIndex),
          name: `Batch Fixture ${String(oracleIndex).padStart(5, "0")}`,
          collector_number: String(index),
          language: "en",
        }),
      );
      finish.run(printingId);
    }
  })();
}
