// Authored live-shape production store for issue #248 startup timing. Test data only.
// Usage: tsx catalog-startup-live-store.ts --root=<dir> [--printings=300000] [--lots=1000000]
//   [--legacy-bytes=4300000000] [--user-bytes=6600000000] [--mappings=12900000]
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import Database from "better-sqlite3";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "../src/catalog-production-activation.js";
import {
  type CatalogReferenceControlIdentity,
  catalogSchemaSha256,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
} from "../src/catalog-reference-control.js";
import { stageScryfallCatalog } from "../src/catalog-staging.js";
import { openDatabase } from "../src/database.js";
import { upgradeNamedCollectionsSchema } from "../src/named-collection-upgrade.js";
import { installRegisteredDeckSchema, validateRegisteredDeckRows } from "../src/registered-decks-schema.js";
import { assertAuthoredStoreRoot } from "./backup-timing-path-guard.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { activateInitialProductionComposition, readProductionApplicationHandle } from "./catalog-production-application.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((value) => value.startsWith("--"))
    .map((value) => {
      const [key, ...rest] = value.slice(2).split("=");
      return [key, rest.join("=") || "true"];
    }),
);
const root = resolve(args.root ?? "");
assert(args.root, "Expected --root=<dir>");
assertAuthoredStoreRoot(root);
const printings = Number(args.printings ?? 300_000);
const lots = Number(args.lots ?? 1_000_000);
const legacyBytes = Number(args["legacy-bytes"] ?? 4_300_000_000);
const userBytes = Number(args["user-bytes"] ?? 6_600_000_000);
const targetMappings = Number(args.mappings ?? 12_900_000);
assert([printings, lots, legacyBytes, userBytes, targetMappings].every((value) => Number.isSafeInteger(value) && value > 0));

const started = performance.now();
const log = (phase: string, extra = "") => console.log(`[store] ${phase} ${Math.round(performance.now() - started)} ms ${extra}`);
const bytes = (db: Database.Database) =>
  Number(db.pragma("page_count", { simple: true })) * Number(db.pragma("page_size", { simple: true }));
const build = join(root, "build");
const store = join(root, "store");

// A partial authored store is gigabytes of rebuildable test data; an interrupted build leaves nothing behind either.
// Only a folder this script created (it carries the marker) is ever deleted.
const marker = join(root, ".ia248-authored-store");
const removeAuthored = () => {
  if (existsSync(marker)) rmSync(root, { recursive: true, force: true });
};
assert(!existsSync(root) || existsSync(marker), `Refusing to delete ${root}: not an authored store (no ${marker})`);
process.once("SIGINT", () => {
  removeAuthored();
  process.exit(130);
});
try {
  removeAuthored();
  await mkdir(build, { recursive: true });
  writeFileSync(marker, "Authored #248 startup timing store; safe to delete.\n");

  // 1) Authored schema-15 source with a live-size legacy catalog.
  const seed = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")).split("\n")[0]!;
  const card = JSON.parse(seed) as Record<string, unknown>;
  const archive = join(build, "bulk.gz");
  const source = join(build, "source.sqlite");
  function* records() {
    for (let i = 0; i < printings; i++) {
      const oracle = `10000000-0000-4000-8000-${(Math.ceil((i + 1) / 6) + 1000).toString(16).padStart(12, "0")}`;
      yield `${JSON.stringify({ ...card, id: randomUUID(), oracle_id: oracle, name: `Synthetic ${Math.ceil((i + 1) / 6)} // Back`, collector_number: `ia248-${i}` })}\n`;
    }
  }
  await pipeline(Readable.from(records()), createGzip(), createWriteStream(archive));
  const compressedSha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
  const staged = await stageScryfallCatalog({
    historicalSchema15Fixture: true,
    compressedFilePath: archive,
    compressedSha256,
    stagingDatabasePath: source,
    minimumRecords: 1,
    batchSize: 1000,
    retrievedAt: "2026-11-04T00:00:00.000Z",
    bulkItem: {
      id: "40000000-0000-4000-8000-000000000248",
      type: "all_cards",
      name: "Authored #248 store",
      updated_at: "2026-11-04T00:00:00.000Z",
      compressed_size: statSync(archive).size,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-ia248.gz",
    },
  });
  assert.equal(staged.recordsRead, printings);
  log("catalog staged", `${staged.printings} printings ${(statSync(source).size / 1e9).toFixed(2)} GB`);

  const db = new Database(source);
  db.pragma("journal_mode=DELETE");
  db.pragma("synchronous=OFF");
  db.prepare("UPDATE source_snapshots SET status='active' WHERE id=?").run(staged.snapshotId);
  db.prepare(`INSERT INTO source_snapshots(id,provider,feed,provider_updated_state,provider_updated_reason,
    retrieved_at,content_sha256,source_schema,status)
    VALUES ('legacy-source','fixture','all_cards','unknown','not-provided','2026-09-27T00:00:00.000Z',?,'fixture-legacy','superseded')`)
    .run("b".repeat(64));
  const printingRows = db.prepare("SELECT printing_id p,oracle_id o FROM printings WHERE oracle_id IS NOT NULL ORDER BY printing_id").all() as { p: string; o: string }[];
  const finishRows = db.prepare("SELECT printing_id p,finish f FROM printing_finishes ORDER BY printing_id,finish").all() as { p: string; f: string }[];
  assert(printingRows.length >= 1000 && finishRows.length >= printingRows.length, "Authored catalog is too small");
  const at = "2026-11-04T00:00:00.000Z";
  db.exec(`
    INSERT INTO commander_rules_profiles VALUES ('ia248-profile',1,'commander-paper-multiplayer','2026-09-28',
      '${"e".repeat(64)}','${staged.snapshotId}','{"fixture":true}','{"fixture":true}','2026-09-28');
    INSERT INTO commander_rules_profile_heads VALUES ('commander-paper-multiplayer','ia248-profile','2026-09-28');
    INSERT INTO import_batches(id,source_namespace,content_sha256,source_content_sha256,adapter_version,status,created_at,applied_at)
      VALUES ('ia248-batch','ia248','${"c".repeat(64)}','${"d".repeat(64)}','ia248-v1','applied','2026-11-04','2026-11-04');
    INSERT INTO import_rows VALUES ('ia248-batch',1,'{"quantity":"1"}','matched','{"method":"printing-id"}',
      '${printingRows[0]!.o}','${printingRows[0]!.p}');
    INSERT INTO decks VALUES ('ia248-deck','2026-11-04',0);
    INSERT INTO deck_versions (id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json)
      VALUES ('ia248-v1','ia248-deck',1,NULL,'2026-11-04','IA248 deck','commander-paper-multiplayer','','{}');
    INSERT INTO deck_heads VALUES ('ia248-deck','ia248-v1');
  `);
  const entry = db.prepare(`INSERT INTO deck_entries(version_id,entry_id,board,quantity,name,identity_state,oracle_id,
    printing_state,printing_id,finish_state,finish) VALUES ('ia248-v1',?,'mainboard',1,'Synthetic','known',?,'printing',?,'exact','nonfoil')`);
  db.transaction(() => {
    for (let i = 0; i < 99; i++) entry.run(`e${i}`, printingRows[i]!.o, printingRows[i]!.p);
  })();
  db.prepare("INSERT INTO deck_presentations VALUES ('ia248-deck',?,0)").run(printingRows[0]!.p);

  // One large authored binder: the mapping and reference scans then see a live-scale row set.
  db.prepare("INSERT INTO collection_sources VALUES ('ia248','manual',?,?)").run(at, at);
  db.prepare("INSERT INTO collection_snapshots VALUES ('ia248-snap','ia248',NULL,NULL,'manual-edit',?)").run(at);
  db.prepare("INSERT INTO collection_source_heads VALUES ('ia248','ia248-snap')").run();
  const lot = db.prepare(`INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,
    source_kind,source_namespace,created_at) VALUES (?,?,?,?,'near-mint','en',1,'manual','ia248',?)`);
  const member = db.prepare("INSERT INTO collection_snapshot_lots VALUES ('ia248-snap',?)");
  db.transaction(() => {
    for (let i = 0; i < lots; i++) {
      const row = printingRows[i % printingRows.length]!, finish = finishRows[i % finishRows.length]!.f;
      const id = `ia248-lot-${i}`;
      lot.run(id, row.o, row.p, finish, at);
      member.run(id);
    }
  }).immediate();
  log("user rows seeded", `${lots} lots`);

  const price = db.prepare(`INSERT INTO price_observations(printing_id,finish,currency,amount_text,amount_state,
    amount_reason,provider,basis,availability_state,available,availability_reason,observed_at,source_snapshot_id)
    VALUES (?,?,'USD',?,'known',NULL,'fixture','daily-estimate','known',1,NULL,?,?)`);
  let priceRows = 0;
  while (bytes(db) < legacyBytes) {
    db.transaction(() => {
      for (let i = 0; i < 100_000; i++) {
        const row = finishRows[(priceRows + i) % finishRows.length]!;
        price.run(
          row.p,
          row.f,
          `${(1 + ((priceRows + i) % 100_000) / 100).toFixed(2)}`,
          `2026-${String(1 + ((priceRows + i) % 9)).padStart(2, "0")}-${String(1 + ((priceRows + i) % 28)).padStart(2, "0")}T00:00:00.000Z`,
          staged.snapshotId,
        );
      }
    }).immediate();
    priceRows += 100_000;
    if (priceRows % 1_000_000 === 0) log("price rows", `${priceRows} rows ${(bytes(db) / 1e9).toFixed(2)} GB`);
  }
  const legacySourceBytes = bytes(db);
  db.close();
  log("legacy catalog sized", `${(legacySourceBytes / 1e9).toFixed(2)} GB ${priceRows} authored price rows`);

  // 2) Verified backup -> production conversion -> composition bootstrap. Each
  // intermediate is removed at its release point so the build stays under the
  // D101 15 GB budget.
  const original = openDatabase(source);
  try {
    await createVerifiedBackup(original, join(build, "original.sqlite"));
  } finally {
    original.close();
  }
  await rm(source, { force: true });
  await rm(archive, { force: true });
  log("verified backup");
  const converted = join(build, "converted");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: join(build, "original.sqlite"), destinationDirectory: converted });
  await rm(join(build, "original.sqlite"), { force: true });
  await rm(join(build, "original.sqlite.manifest.json"), { force: true });
  log("converted");
  await initializeProductionCatalogStore({ conversionDirectory: converted, destinationDirectory: store, composition: true, evidenceLayout: "legacy" });
  for (const name of ["legacy-catalog.sqlite", "user.sqlite", "conversion.json"])
    try {
      unsealOwnedWindowsFile(join(converted, name));
    } catch {
      /* already absent */
    }
  unsealOwnedWindowsDirectory(converted);
  await rm(converted, { recursive: true, force: true });
  log("bootstrapped");
  const checkpoint = join(store, "initialization.json");
  let handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
  await activateInitialProductionComposition(handle);
  log("initial activation");

  // 3) In-place named-collections and registered-decks facets (same authored DDL as the fixtures).
  {
    const user = new Database(handle.userPath, { fileMustExist: true });
    try {
      const named = upgradeNamedCollectionsSchema(user, handle.controls);
      let controls: CatalogReferenceControlIdentity = named.controls;
      const before = readProductionActivationSnapshot(user);
      const expected = new Database(":memory:");
      let schemaSha256: string;
      try {
        for (const type of ["table", "index", "trigger"])
          for (const row of user
            .prepare("SELECT sql FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name")
            .all(type) as { sql: string }[])
            expected.exec(row.sql);
        assert.equal(catalogSchemaSha256(expected), controls.schemaSha256, "Facet source DDL cannot be reproduced");
        expected.transaction(() => installRegisteredDeckSchema(expected)).immediate();
        schemaSha256 = catalogSchemaSha256(expected);
      } finally {
        expected.close();
      }
      controls = { ...controls, schemaSha256 };
      withCatalogReferenceToken(user, before.reference, () => {
        installRegisteredDeckSchema(user);
        validateRegisteredDeckRows(user);
        assert.equal(catalogSchemaSha256(user), controls.schemaSha256, "Unexpected registered-deck DDL");
      });
      validateCatalogReferenceControl(user, controls, productionCompositionExtensionFor(user));
      const body = JSON.parse(await readFile(checkpoint, "utf8")) as Record<string, unknown>;
      await writeFile(
        checkpoint,
        `${JSON.stringify({ ...body, controlFormat: "composition-named-collections-registered-decks-v1", controls }, null, 2)}\n`,
      );
      handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    } finally {
      user.close();
    }
  }
  log("facets installed");

  // 4) Authored historical dependency sets fill the live mapping-table distribution.
  {
    const user = new Database(handle.userPath, { fileMustExist: true });
    user.pragma("journal_mode=DELETE");
    user.pragma("synchronous=OFF");
    user.function("catalog_activation_authorized", () => 1);
    const active = user
      .prepare("SELECT set_id,source_snapshot_id FROM catalog_dependency_sets ORDER BY rowid DESC LIMIT 1")
      .get() as { set_id: string; source_snapshot_id: string };
    const existingMappings = (user.prepare("SELECT count(*) n FROM catalog_dependency_mappings").get() as { n: number }).n;
    const setIds = Array.from({ length: 4 }, () => randomUUID());
    const insertSet = user.prepare("INSERT INTO catalog_dependency_sets VALUES (?,?,?,?,?,?,?)");
    for (const setId of setIds) insertSet.run(setId, "legacy-baseline", active.source_snapshot_id, "0", "a".repeat(64), "b".repeat(64), 0);
    const insert = user.prepare("INSERT INTO catalog_dependency_mappings VALUES (?,?,?,?)");
    const evidence = (index: number) => JSON.stringify({
      family: "printing",
      key: [`ia248-${index}`],
      generationId: "legacy-baseline",
      sourceSnapshotId: active.source_snapshot_id,
      state: "known",
      evidenceSha256: createHash("sha256").update(`ia248:${index}`).digest("hex"),
      retained: { table: "inventory_lots", rowKey: [`ia248-lot-${index % lots}`] },
    });
    for (let written = existingMappings; written < targetMappings; written += 100_000) {
      const count = Math.min(100_000, targetMappings - written);
      user.transaction(() => {
        for (let i = 0; i < count; i++) {
          const index = written + i;
          insert.run(setIds[index % setIds.length]!, "printing", JSON.stringify([`ia248-${index}`]), evidence(index));
        }
      }).immediate();
      if ((written + count) % 1_000_000 < 100_000) log("mapping rows", `${written + count} rows ${(bytes(user) / 1e9).toFixed(2)} GB`);
    }
    let fillIndex = targetMappings;
    while (bytes(user) < userBytes) {
      user.transaction(() => {
        for (let i = 0; i < 100_000; i++) {
          const index = fillIndex++;
          insert.run(setIds[index % setIds.length]!, "image", JSON.stringify(["ia248", 0, index]), evidence(index));
        }
      }).immediate();
    }
    user.exec("PRAGMA optimize");
    user.pragma("journal_mode=WAL");
    user.pragma("wal_checkpoint(TRUNCATE)");
    user.close();
    log("mappings authored", `${targetMappings} authored rows ${(statSync(handle.userPath).size / 1e9).toFixed(2)} GB user file`);
  }

  const result = {
    format: "mtg-tool-startup-live-store-v1",
    root,
    printings,
    priceRows,
    lots,
    legacyBytes: statSync(join(store, "components", "legacy-catalog.sqlite")).size,
    userBytes: statSync(handle.userPath).size,
    checkpoint,
    checkpointSha256: await sha256File(checkpoint),
    node: process.version,
    sqlite: String(new Database(":memory:").prepare("SELECT sqlite_version()").pluck().get()),
    betterSqlite3: "12.6.2",
    builtAt: new Date().toISOString(),
  };
  await writeFile(join(root, "build.json"), `${JSON.stringify(result, null, 2)}\n`);
  log("store ready", `${(result.legacyBytes / 1e9).toFixed(2)} GB legacy + ${(result.userBytes / 1e9).toFixed(2)} GB user`);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  try {
    removeAuthored();
  } catch (cleanup) {
    console.error("cleanup failed", root, cleanup);
  }
}
