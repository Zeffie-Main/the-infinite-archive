// Synthetic-fixture classification: genuine native/worker/HTTP/recovery paths.
import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, readSync, writeFileSync, writeSync } from "node:fs";
import { cp, rename } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { buildApp } from "../../../apps/api/src/app.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { sha256File } from "../src/backup.js";
import { productionCompositionExtensionFor } from "../src/catalog-production-activation.js";
import {
  catalogSchemaSha256,
  readCatalogReferenceToken,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
  type CatalogStartupValidationProof,
} from "../src/catalog-reference-control.js";
import {
  openProductionCompositionReadStore,
  openProductionCompositionWriteStore,
} from "../src/catalog-production-composition-read-store.js";
import { createProductionCatalogMaintenanceStore } from "./catalog-production-maintenance.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { createNamedCollectionFixture, namedCollectionFixtureSnapshotOf } from "./named-collection-api-fixture.js";
import { readProductionApplicationHandle, openProductionApplicationStores } from "./catalog-production-application.js";
import { restoreProductionCompositionBackup } from "./catalog-production-composition-backup.js";

const factsFacet = process.argv.includes("--facts");
const fixture = await createNamedCollectionFixture({ commanderFacts: factsFacet });
const baseline = await fixture.takeSnapshot();
const checkpoint = fixture.paths.namedCheckpoint;
const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
fixture.stores.close();
const threads = createRequire(import.meta.url)("node:worker_threads") as { Worker: typeof import("node:worker_threads").Worker };
const OriginalWorker = threads.Worker;
const originalPragma = Database.prototype.pragma;
// Authored probe entry: a worker-side user-store scan is observable because it throws.
const probePath = join(fixture.root, "startup-worker-scan-probe.ts");
const probeEntry = pathToFileURL(probePath).href;
writeFileSync(
  probePath,
  `import Database from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("better-sqlite3")).href)};
const pragma = Database.prototype.pragma;
const userPath = ${JSON.stringify(handle.userPath.toLowerCase())};
Database.prototype.pragma = function (sql, ...args) {
  if (sql === "integrity_check" && String(this.name).toLowerCase() === userPath)
    throw new Error("Authored startup worker scan");
  return Reflect.apply(pragma, this, [sql, ...args]);
};
await import(${JSON.stringify(new URL("./catalog-production-maintenance-worker.ts", import.meta.url).href)});`,
);
let recoverProbe: string | undefined;
let forgedProof: CatalogStartupValidationProof | undefined;
let recoveries = 0;
threads.Worker = class extends OriginalWorker {
  constructor(...args: ConstructorParameters<typeof OriginalWorker>) {
    const options = args[1];
    if (options?.workerData?.job?.kind === "recover") {
      recoveries++;
      if (recoverProbe)
        args[1] = {
          ...options,
          workerData: {
            ...options.workerData,
            entry: recoverProbe,
            ...(forgedProof ? { startupValidation: forgedProof } : {}),
          },
        };
    }
    super(...args);
  }
};
syncBuiltinESMExports();
let completed = false;
let stores: Awaited<ReturnType<typeof openProductionApplicationStores>> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const rows: { mode: string; recoveries: number }[] = [];
try {
  for (const mode of ["runtime", "raw", "runtime-again"]) {
    const beforeCount = recoveries;
    const checks: { integrity: number; foreignKeys: number }[] = [];
    const ownedConnections: Database.Database[] = [];
    const connections = new WeakMap<object, number>();
    Database.prototype.pragma = function (sql: string, ...args: unknown[]) {
      if (this.name.toLowerCase() === handle.userPath.toLowerCase() && /^(?:integrity_check|foreign_key_check)$/iu.test(sql)) {
        let index = connections.get(this);
        if (index === undefined) { index = checks.length; connections.set(this, index); ownedConnections.push(this); checks.push({ integrity: 0, foreignKeys: 0 }); }
        checks[index]![sql === "integrity_check" ? "integrity" : "foreignKeys"]++;
      }
      return Reflect.apply(originalPragma, this, [sql, ...args]);
    };
    const stages: string[] = [];
    // A worker-side scan during startup is observable too: the probe throws, so
    // removing the recovery hand-off fails the start instead of passing silently.
    recoverProbe = probeEntry;
    try {
      stores = await openProductionApplicationStores(handle, undefined, undefined, {
        onPerformanceStage(stage, milliseconds) {
          assert(Number.isFinite(milliseconds) && milliseconds >= 0);
          stages.push(stage);
          if (stage === "writer-user-validation") throw new Error("Diagnostic observers cannot affect startup");
        },
      });
    } finally {
      recoverProbe = undefined;
    }
    for (const stage of ["stamp-cleanup", "startup-admission", "recovery-user-open", "recovery-user-validation",
      "recovery", "status-user-open", "status-user-validation", "writer-user-open", "writer-user-validation",
      "reader-user-open", "reader-user-validation", "closure-validation", "maintenance-status"])
      assert(stages.includes(stage), `Missing startup timing ${stage}`);
    assert(stages.some(stage => /^component-legacy-baseline-stamp-(matched|missed)$/u.test(stage)), "Missing component stamp timing");
    Database.prototype.pragma = originalPragma;
    assert.equal(recoveries - beforeCount, 1, "Every fresh bundle executes real recovery");
    assert.deepEqual(checks, [{ integrity: 1, foreignKeys: 1 }], "One shared admission scan serves every owner");
    assert.equal(Object.hasOwn(stores.runtimeMaintenance, "recover"), false);
    assert.equal(typeof stores.runtimeMaintenance.check, "function", "The production API must expose catalog checks");
    app = await buildApp({ catalogReadStore: stores.reader, catalogWriteStore: stores.writer,
      catalogMaintenanceStore: mode === "raw" ? stores.maintenance : stores.runtimeMaintenance,
      backupDirectory: join(fixture.root, "runtime-backups"), imageCacheDirectory: false, serveWeb: false });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address(); assert(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`);
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json() as { catalogAvailability: string }).catalogAvailability, "healthy");
    const lease = await stores.reader.acquire();
    try { assert.deepEqual(namedCollectionFixtureSnapshotOf(lease.connection), baseline); } finally { lease.release(); }
    assert.equal(recoveries - beforeCount, mode === "raw" ? 2 : 1, "Raw API fallback still executes its startup recovery");
    rows.push({ mode, recoveries: recoveries - beforeCount });
    await app.close(); app = undefined;
    const runtime = stores.runtimeMaintenance;
    stores.close(); stores = undefined;
    assert(ownedConnections.every(connection => !connection.open), "All three native connections must close with their bundle");
    await assert.rejects(runtime.status(), /closed/u);
    await assert.rejects(runtime.backup(join(fixture.root, "closed-backup")), /closed/u);
  }
  const failureCount = recoveries;
  const failedStages: string[] = [];
  await assert.rejects(openProductionApplicationStores({ ...handle, controls: { ...handle.controls, schemaSha256: "0".repeat(64) } }, undefined, undefined, { onPerformanceStage: stage => { failedStages.push(stage); } }), /schema changed/iu);
  assert(failedStages.includes("startup-admission"), "Failed admission must still report its timing");
  assert.equal(recoveries - failureCount, 0, "Admission failure must refuse before any recovery owner starts");
  const guard = openCatalogFileGuard(handle.userPath); guard.assertHeld(); guard.close();

  // Inject a native scan failure in the one admission connection and prove it
  // refuses before recovery and closes that connection.
  let integrityCalls = 0;
  const failedConnections = new Set<Database.Database>();
  Database.prototype.pragma = function (sql: string, ...args: unknown[]) {
    if (this.name.toLowerCase() === handle.userPath.toLowerCase()) failedConnections.add(this);
    if (this.name.toLowerCase() === handle.userPath.toLowerCase() && sql === "integrity_check") {
      integrityCalls++;
      throw new Error("Authored shared admission failure");
    }
    return Reflect.apply(originalPragma, this, [sql, ...args]);
  };
  try { await assert.rejects(openProductionApplicationStores(handle), /Authored shared admission/u); }
  finally { Database.prototype.pragma = originalPragma; }
  assert.equal(integrityCalls, 1);
  assert.equal(failedConnections.size, 1);
  assert([...failedConnections].every(connection => !connection.open), "Failed admission must close its native connection");
  const afterFailure = recoveries;
  stores = await openProductionApplicationStores(handle);
  assert.equal(recoveries - afterFailure, 1, "Retry always performs a fresh native recovery");
  const exact = await stores.reader.acquire();
  try { assert.deepEqual(namedCollectionFixtureSnapshotOf(exact.connection), baseline); } finally { exact.release(); }
  // Manual/operator recovery remains a fresh command, never a memoized flag.
  const manualCount = recoveries; await stores.maintenance.recover!(); assert.equal(recoveries - manualCount, 1);
  // A later manual recovery gets no startup proof: it runs its own full scan.
  recoverProbe = probeEntry;
  const scanCount = recoveries;
  await assert.rejects(stores.maintenance.recover!(), /Authored startup worker scan/u);
  assert.equal(recoveries - scanCount, 1);
  // A hand-built workerData proof that does not match the file cannot skip that scan.
  const tokenProbe = new Database(handle.userPath, { fileMustExist: true });
  try {
    forgedProof = {
      userPath: handle.userPath,
      identity: { ...handle.controls },
      token: readCatalogReferenceToken(tokenProbe),
      file: { dev: "0", ino: "0", size: "0", mtimeNs: "0" },
    };
  } finally { tokenProbe.close(); }
  const forgedCount = recoveries;
  await assert.rejects(stores.maintenance.recover!(), /Authored startup worker scan/u);
  assert.equal(recoveries - forgedCount, 1);
  forgedProof = undefined;
  recoverProbe = undefined;
  const schemaProbe = new Database(handle.userPath, { fileMustExist: true });
  try {
    schemaProbe.exec("CREATE TABLE startup_owner_schema_probe(id INTEGER PRIMARY KEY)");
    await assert.rejects(stores.runtimeMaintenance.status(), /schema changed since startup/u);
    await assert.rejects(stores.runtimeMaintenance.rulesStatus!(), /schema changed since startup/u);
  } finally { schemaProbe.exec("DROP TABLE startup_owner_schema_probe"); schemaProbe.close(); }
  stores.close(); stores = undefined;
  // Reopen after the temporary drift; the existing proof is not silently reset.
  stores = await openProductionApplicationStores(handle);
  const backup = join(fixture.root, "startup-owner-backup");
  await stores.runtimeMaintenance.backup(backup);
  stores.close(); stores = undefined;

  // Every owner refuses a corrupt store when it has no shared admission proof.
  const copyStore = async (name: string) => {
    const directory = join(fixture.root, name);
    await cp(join(fixture.root, "named-upgrade"), directory, { recursive: true });
    unsealOwnedWindowsDirectory(directory);
    const userPath = join(directory, "user.sqlite");
    unsealOwnedWindowsFile(userPath);
    return { userPath, checkpoint: join(directory, "restoration.json") };
  };
  // A store left with committed WAL frames (unclean shutdown) must still share
  // one admission scan: closing the admission connection first would checkpoint
  // that WAL and invalidate its proof for every later owner.
  {
    const walSource = join(fixture.root, "startup-owner-wal-source");
    await cp(join(fixture.root, "named-upgrade"), walSource, { recursive: true });
    unsealOwnedWindowsDirectory(walSource);
    const sourceUser = join(walSource, "user.sqlite");
    unsealOwnedWindowsFile(sourceUser);
    const sourceDb = new Database(sourceUser);
    const walDirectory = join(fixture.root, "startup-owner-wal");
    try {
      sourceDb.pragma("journal_mode = WAL");
      sourceDb.pragma("wal_autocheckpoint = 0");
      validateCatalogReferenceControl(sourceDb, handle.controls, productionCompositionExtensionFor(sourceDb));
      withCatalogReferenceToken(sourceDb, readCatalogReferenceToken(sourceDb), () => {
        // Commit and roll back a row in one frame so the store's content and the
        // fixture snapshot are unchanged while -wal still holds committed frames.
        sourceDb.exec("INSERT INTO catalog_oracle_identities VALUES('startup-wal-frame')");
        sourceDb.exec("DELETE FROM catalog_oracle_identities WHERE oracle_id='startup-wal-frame'");
      });
      assert(existsSync(`${sourceUser}-wal`), "Authored store must retain committed WAL frames");
      await cp(walSource, walDirectory, { recursive: true });
    } finally { sourceDb.close(); }
    unsealOwnedWindowsDirectory(walDirectory);
    const walUser = join(walDirectory, "user.sqlite");
    unsealOwnedWindowsFile(walUser);
    const walCheckpoint = join(walDirectory, "restoration.json");
    const walHandle = await readProductionApplicationHandle(walCheckpoint, await sha256File(walCheckpoint));
    const walChecks: { integrity: number; foreignKeys: number }[] = [];
    const walConnections = new WeakMap<object, number>();
    Database.prototype.pragma = function (sql: string, ...args: unknown[]) {
      if (this.name.toLowerCase() === walUser.toLowerCase() && /^(?:integrity_check|foreign_key_check)$/iu.test(sql)) {
        let index = walConnections.get(this);
        if (index === undefined) { index = walChecks.length; walConnections.set(this, index); walChecks.push({ integrity: 0, foreignKeys: 0 }); }
        walChecks[index]![sql === "integrity_check" ? "integrity" : "foreignKeys"]++;
      }
      return Reflect.apply(originalPragma, this, [sql, ...args]);
    };
    try { stores = await openProductionApplicationStores(walHandle); }
    finally { Database.prototype.pragma = originalPragma; }
    assert.deepEqual(walChecks, [{ integrity: 1, foreignKeys: 1 }], "A WAL-bearing store shares one admission scan");
    stores.close(); stores = undefined;
  }
  const assertOwnersRefuse = async (checkpoint: string, pattern: RegExp) => {
    const corruptHandle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    await assert.rejects(openProductionApplicationStores(corruptHandle), pattern);
    const maintenance = createProductionCatalogMaintenanceStore(corruptHandle);
    try {
      assert.throws(() => maintenance.prepareStatusConnection(), pattern);
      await assert.rejects(maintenance.recover!(), pattern);
    } finally { maintenance.close(); }
    assert.throws(() => openProductionCompositionWriteStore(corruptHandle), pattern);
    await assert.rejects(openProductionCompositionReadStore(corruptHandle), pattern);
  };

  const fkCopy = await copyStore("startup-owner-corrupt-fk");
  {
    const db = new Database(fkCopy.userPath);
    try {
      const originalSchema = catalogSchemaSha256(db);
      const triggers = db
        .prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='deck_presentations'")
        .all() as { name: string; sql: string }[];
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.pragma("foreign_keys=OFF");
      const changed = db.prepare("UPDATE deck_presentations SET artwork_face_index=20").run();
      assert(changed.changes > 0, "Fixture needs a deck presentation to corrupt");
      db.pragma("foreign_keys=ON");
      for (const trigger of triggers) db.exec(trigger.sql);
      assert.equal(catalogSchemaSha256(db), originalSchema, "Foreign-key corruption must preserve the schema");
    } finally { db.close(); }
  }
  await assertOwnersRefuse(fkCopy.checkpoint, /foreign-key check found/u);

  const integrityCopy = await copyStore("startup-owner-corrupt-integrity");
  {
    const db = new Database(integrityCopy.userPath);
    let schemaSha256: string, pageSize: number;
    let tables: { name: string; rootpage: number }[];
    try {
      schemaSha256 = catalogSchemaSha256(db);
      pageSize = db.pragma("page_size", { simple: true }) as number;
      tables = db
        .prepare("SELECT name,rootpage FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string; rootpage: number }[];
    } finally { db.close(); }
    let corrupted = false;
    for (const table of tables!) {
      for (const delta of [1, 2, 5, 8, 10]) {
        const offset = table.rootpage * pageSize! + delta;
        const fd = openSync(integrityCopy.userPath, "r+");
        const byte = Buffer.alloc(1);
        readSync(fd, byte, 0, 1, offset);
        const original = byte[0]!;
        byte[0] = original ^ 0xff;
        writeSync(fd, byte, 0, 1, offset);
        closeSync(fd);
        let failed = false;
        try {
          const probe = new Database(integrityCopy.userPath);
          try {
            const check = probe.pragma("integrity_check") as { integrity_check: string }[];
            failed = catalogSchemaSha256(probe) === schemaSha256! &&
              (check.length !== 1 || check[0]?.integrity_check !== "ok");
          } finally { probe.close(); }
        } catch { /* Unreadable corruption is not the integrity-only case. */ }
        if (failed) { corrupted = true; break; }
        const restore = openSync(integrityCopy.userPath, "r+");
        byte[0] = original;
        writeSync(restore, byte, 0, 1, offset);
        closeSync(restore);
      }
      if (corrupted) break;
    }
    assert(corrupted, "Could not author an integrity-only corruption");
  }
  await assertOwnersRefuse(integrityCopy.checkpoint, /integrity check failed|malformed|corrupt/iu);

  const restored = join(fixture.root, "startup-owner-recovered");
  await restoreProductionCompositionBackup({ ...handle, backupDirectory: backup, destinationDirectory: restored });
  await rename(join(fixture.root, "named-upgrade"), join(fixture.root, "original-startup-owner-absent"));
  const restoredCheckpoint = join(restored, "restoration.json");
  const recovered = await readProductionApplicationHandle(restoredCheckpoint, await sha256File(restoredCheckpoint));
  stores = await openProductionApplicationStores(recovered);
  const recoveredLease = await stores.reader.acquire();
  try { assert.deepEqual(namedCollectionFixtureSnapshotOf(recoveredLease.connection), baseline); } finally { recoveredLease.release(); }
  stores.close(); stores = undefined;
  console.log(JSON.stringify({ passed: true, factsFacet, startup: rows, singleSharedScan: true,
    closedViewRefused: true, malformedAdmissionRefused: true, admissionFailureDrained: true,
    retryAndManualRecoveryFresh: true, schemaDriftRefused: true, ownersRefuseCorruptStore: true,
    allTablesAndIndependentRecoveryExact: true, originalApplicationAbsent: true,
    privateInputUsed: false, normalSelectionChanged: false }));
  completed = true;
} catch (error) {
  await fixture.preserveFailureReceipt({ stage: "production-startup-owner", error: error instanceof Error ? error.stack : String(error) });
  throw error;
} finally {
  Database.prototype.pragma = originalPragma; threads.Worker = OriginalWorker; syncBuiltinESMExports();
  await app?.close(); stores?.close();
  if (completed) await fixture.dispose(); else fixture.stores.close();
}
