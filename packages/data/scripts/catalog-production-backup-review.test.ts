import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, cp, lstat, mkdir, mkdtemp, open, readdir, rename, rm, symlink, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { createProductionCompositionBackup, probeProductionCompositionBackupDestination } from "./catalog-production-composition-backup.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { createProductionCatalogMaintenanceStore } from "./catalog-production-maintenance.js";
import { createCommanderProfileSetupFixture, removeCommanderProfileSetupFixture } from "./commander-profile-setup-fixture.js";

const childFlag = "--authored-backup-review-child";

async function copyProductionStore(sourceRoot: string, targetRoot: string) {
  await mkdir(targetRoot);
  const source = new Database(join(sourceRoot, "user.sqlite"), { readonly: true, fileMustExist: true });
  try {
    await source.backup(join(targetRoot, "user.sqlite"));
  } finally {
    source.close();
  }
  await cp(join(sourceRoot, "components"), join(targetRoot, "components"), { recursive: true });
  unsealOwnedWindowsDirectory(targetRoot);
  unsealOwnedWindowsDirectory(join(targetRoot, "components"));
  const legacy = join(targetRoot, "components", "legacy-catalog.sqlite");
  unsealOwnedWindowsFile(legacy);
  return { userPath: join(targetRoot, "user.sqlite"), components: join(targetRoot, "components"), legacy };
}
async function withUserWrite(path: string, work: (db: Database.Database) => void) {
  const db = new Database(path, { fileMustExist: true });
  try {
    // Isolated fixture mutation only: production triggers expect owner functions
    // to be registered by the writer validator.
    db.function("catalog_activation_authorized", () => 1);
    db.function("catalog_gate_authorized", () => 1);
    db.transaction(() => work(db))();
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.pragma("journal_mode=DELETE");
  } finally {
    db.close();
  }
}
async function withTriggeredMutation(path: string, table: string, work: (db: Database.Database) => void) {
  await withUserWrite(path, db => {
    const triggers = db
      .prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?")
      .all(table) as { name: string; sql: string }[];
    for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name.replaceAll('"', '""')}"`);
    work(db);
    // Recreate the exact DDL so the pinned schema hash is unchanged. Only the
    // targeted data is malformed for the authored refusal.
    for (const trigger of triggers) db.exec(trigger.sql);
  });
}
function forgedRegistration(generationId: string, receiptPath: string, sizeBytes: number) {
  const snapshotId = randomUUID();
  const receipt = {
    format: "mtg-tool-production-candidate-registration-v1",
    path: receiptPath,
    manifest: {
      format: "mtg-tool-catalog-candidate-v1",
      schemaVersion: 1,
      normalizationVersion: "scryfall-catalog-v1",
      generationId,
      fingerprint: "a".repeat(64),
      source: {
        schemaVersion: 1,
        snapshotId,
        provider: "scryfall",
        feed: "all_cards",
        providerUpdatedAt: { state: "unknown", reason: "not-provided" },
        retrievedAt: "2026-10-18T00:00:00.000Z",
        contentSha256: "b".repeat(64),
        sourceSchema: "scryfall-all-cards-v1",
      },
      runtimeVersion: "authored-review",
      sha256: "c".repeat(64),
      sizeBytes,
      inspection: {
        schemaSha256: "d".repeat(64),
        rows: [],
        sequencesSha256: "e".repeat(64),
        records: 1,
        oracleCount: 1,
        sourceSnapshotId: snapshotId,
      },
    },
  };
  return { json: JSON.stringify(receipt), sha: catalogEvidenceSha256(receipt) };
}
function insertForged(db: Database.Database, generationId: string, forged: ReturnType<typeof forgedRegistration>) {
  db.prepare("INSERT INTO catalog_store_components VALUES(?,?,?)").run(generationId, forged.json, forged.sha);
}
async function assertAbsent(path: string) {
  await assert.rejects(lstat(path), error => (error as NodeJS.ErrnoException).code === "ENOENT");
}


async function proveReview() {
  const root = await mkdtemp(join(tmpdir(), "mtg-backup-review-"));
  const fixture = await createCommanderProfileSetupFixture(root);
  const reviewSources: string[] = [];
  const store = createProductionCatalogMaintenanceStore(fixture.handle, undefined, undefined, undefined, undefined, {
    onBackupReviewSource: (source) => reviewSources.push(source),
  });
  const destination = join(root, "reviewed-destination");
  const linked = join(root, "linked-destination");
  let linkCreated = false;
  try {
    await mkdir(destination);
    const before = await store.status();
    const review = await store.reviewBackupDestination!(destination);
    assert.equal(review.directory.toLowerCase(), destination.toLowerCase());
    assert(review.capacity.sufficient);
    assert(review.capacity.sourceBytes > 0);
    assert.equal(BigInt(review.capacity.requiredAdditionalBytes), BigInt(review.capacity.sourceBytes) * 8n + 256n * 1024n * 1024n);
    assert(Object.isFrozen(review) && Object.isFrozen(review.capacity));
    assert.deepEqual(await readdir(destination), [], "Review must not create output");
    assert.deepEqual(reviewSources, ["worker"], "First review measures through the worker");

    // A second review of unchanged source must reuse the measured fingerprint,
    // skip worker/DB work, and still create nothing.
    const repeated = await store.reviewBackupDestination!(destination);
    assert.deepEqual(reviewSources, ["worker", "cache"], "Unchanged source must hit the bounded review cache");
    assert.equal(repeated.capacity.sourceBytes, review.capacity.sourceBytes);
    assert.deepEqual(await readdir(destination), [], "Cached review must not create output");

    // Capacity is never cached: writing bytes on the volume must lower the
    // available figure even while the source fingerprint still hits.
    const fill = join(root, "capacity-fill.bin");
    await writeFile(fill, Buffer.alloc(8 * 1024 * 1024));
    try {
      const freshCapacity = await store.reviewBackupDestination!(destination);
      assert.equal(reviewSources.at(-1), "cache", "Source cache should still be valid");
      assert(
        BigInt(freshCapacity.capacity.availableBytes) < BigInt(review.capacity.availableBytes),
        "Cached review must re-measure destination capacity",
      );
    } finally {
      await rm(fill, { force: true });
    }

    // A user-store metadata change invalidates the cache even when its review
    // remains valid (the authored fixture only changes the file timestamp).
    await utimes(fixture.handle.userPath, new Date(), new Date(Date.now() + 60_000));
    await store.reviewBackupDestination!(destination);
    assert.equal(reviewSources.at(-1), "worker", "Changed user.sqlite must force a fresh probe");
    await store.reviewBackupDestination!(destination);
    assert.equal(reviewSources.at(-1), "cache", "Unchanged source should cache again after a miss");

    // A registered component change invalidates the same cache.
    const legacyPath = fixture.handle.legacy.identity.path;
    unsealOwnedWindowsFile(legacyPath);
    await utimes(legacyPath, new Date(), new Date(Date.now() + 60_000));
    await store.reviewBackupDestination!(destination);
    assert.equal(reviewSources.at(-1), "worker", "Changed component metadata must force a fresh probe");
    await store.reviewBackupDestination!(destination);
    assert.equal(reviewSources.at(-1), "cache", "Unchanged components should cache again after a miss");

    // Pre-abort and mid-worker abort settle as rejections; a retry is not blocked
    // and no reviewable output exists.
    await assert.rejects(
      store.reviewBackupDestination!(destination, { signal: AbortSignal.abort(new Error("authored review pre-abort")) }),
      /authored review pre-abort|abort/iu,
    );
    const abortStore = createProductionCatalogMaintenanceStore(fixture.handle);
    try {
      const aborting = new AbortController();
      const pendingAbort = abortStore.reviewBackupDestination!(destination, { signal: aborting.signal });
      setTimeout(() => aborting.abort(new Error("authored mid-review abort")), 50);
      await assert.rejects(pendingAbort, /authored mid-review abort|abort/iu);
      const retried = await abortStore.reviewBackupDestination!(destination);
      assert(retried.capacity.sufficient, "Immediate retry after abort must succeed");
      assert.deepEqual(await readdir(destination), [], "Aborted review must not create output");
    } finally {
      abortStore.close();
    }

    await assert.rejects(store.backup(join(destination, "clone.bundle"), { ...review }), /not valid for this maintenance store/u);
    await assert.rejects(store.backup(join(root, "outside.bundle"), review), /outside the reviewed directory/u);
    const other = createProductionCatalogMaintenanceStore(fixture.handle);
    try { await assert.rejects(other.backup(join(destination, "other-store.bundle"), review), /not valid for this maintenance store/u); }
    finally { other.close(); }
    const backup = await store.backup(join(destination, "backup.bundle"), review);
    assert.equal(backup.bundleFormat, "mtg-tool-catalog-composition-backup-v1");
    await assert.rejects(store.backup(join(destination, "replay.bundle"), review), /not valid for this maintenance store/u);

    const parallel = await store.reviewBackupDestination!(destination);
    const results = await Promise.allSettled([
      store.backup(join(destination, "parallel-a.bundle"), parallel),
      store.backup(join(destination, "parallel-b.bundle"), parallel),
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1, "One review must not authorize concurrent launches");
    assert.equal(results.filter(result => result.status === "rejected").length, 1);

    const expired = await store.reviewBackupDestination!(destination);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 300_001;
      await assert.rejects(store.backup(join(destination, "expired.bundle"), expired), /expired/u);
    } finally { Date.now = realNow; }

    const moved = join(root, "replaceable");
    await mkdir(moved);
    const changed = await store.reviewBackupDestination!(moved);
    await rename(moved, join(root, "retained-original-directory"));
    await mkdir(moved);
    await assert.rejects(store.backup(join(moved, "changed.bundle"), changed), /directory changed/u);
    await symlink(destination, linked, "junction");
    linkCreated = true;
    await assert.rejects(store.reviewBackupDestination!(linked), /link|canonical|plain/u);
    await assert.rejects(store.reviewBackupDestination!(dirname(fixture.handle.userPath)), /cannot overlap/u);

    // The folder must be a plain local directory outside the OS write domain.
    // Every refusal happens before the worker, cache or any destination output.
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    await assert.rejects(store.reviewBackupDestination!(parse(systemRoot).root), /drive root/u);
    await assert.rejects(store.reviewBackupDestination!(systemRoot), /Windows system directory/u);
    await assert.rejects(store.reviewBackupDestination!(join(systemRoot, "Temp")), /Windows system directory/u);
    await assert.rejects(store.reviewBackupDestination!("\\\\server\\share\\backups"), /absolute local drive path/u);
    await assert.rejects(store.reviewBackupDestination!("\\\\.\\C:\\backups"), /absolute local drive path/u);
    await assert.rejects(store.reviewBackupDestination!("relative\\backups"), /absolute local drive path/u);
    await assert.rejects(store.reviewBackupDestination!(join(root, "missing-destination")), /ENOENT/u);
    await assert.rejects(store.reviewBackupDestination!(join(destination, "trailing") + "."), /Unsafe conversion path/u);
    await assert.rejects(store.reviewBackupDestination!(join(destination, "trailing") + " "), /Unsafe conversion path/u);
    const closing = createProductionCatalogMaintenanceStore(fixture.handle);
    const closingReview = await closing.reviewBackupDestination!(destination);
    const pendingCloseRace = closing.backup(join(destination, "closed-owner.bundle"), closingReview);
    closing.close();
    await assert.rejects(pendingCloseRace, /closed/u);

    const probe = (copy: { userPath: string }, target: string, controls = fixture.handle.controls) =>
      probeProductionCompositionBackupDestination({
        userPath: copy.userPath,
        controls,
        legacy: fixture.handle.legacy,
        destinationDirectory: target,
      });
    const targets = join(root, "probe-targets");
    await mkdir(targets);
    let targetIndex = 0;
    const nextTarget = () => join(targets, `target-${++targetIndex}`);
    const sourceRoot = dirname(fixture.handle.userPath);
    const dbStore = await copyProductionStore(sourceRoot, join(root, "db-probe-store"));
    const fileStore = await copyProductionStore(sourceRoot, join(root, "file-probe-store"));
    const baseUser = join(root, "base-user.sqlite");
    await copyFile(dbStore.userPath, baseUser);
    const pristineLegacy = join(root, "pristine-legacy.sqlite");
    await copyFile(fixture.handle.legacy.identity.path, pristineLegacy);
    unsealOwnedWindowsFile(pristineLegacy);
    const resetUser = async () => {
      for (const suffix of ["-wal", "-shm"]) await rm(dbStore.userPath + suffix, { force: true });
      await copyFile(baseUser, dbStore.userPath);
    };

    // Bounded metadata review is conservative and creates no target.
    const reviewed = nextTarget();
    const preliminary = await probe(dbStore, reviewed);
    assert(preliminary.sufficient, JSON.stringify(preliminary));
    assert(
      BigInt(preliminary.sourceBytes) >=
        BigInt((await lstat(dbStore.userPath)).size) + BigInt((await lstat(dbStore.legacy)).size),
    );
    await assertAbsent(reviewed);

    await withTriggeredMutation(dbStore.userPath, "catalog_store_components", db => {
      db.prepare("UPDATE catalog_store_components SET receipt_sha256=? WHERE generation_id='legacy-baseline'")
        .run("0".repeat(64));
    });
    await assert.rejects(probe(dbStore, nextTarget()), /receipt hash changed/u);
    await resetUser();

    await assert.rejects(
      probe(dbStore, nextTarget(), { ...fixture.handle.controls, schemaSha256: "0".repeat(64) }),
      /schema changed|Unsupported|Production catalog/u,
    );
    await assert.rejects(
      probe(
        dbStore,
        nextTarget(),
        { ...fixture.handle.controls, format: "not-a-production-store" } as unknown as typeof fixture.handle.controls,
      ),
      /Unsupported catalog production store format/u,
    );
    await assert.rejects(
      probe(dbStore, nextTarget(), {
        ...fixture.handle.controls,
        storeId: "00000000-0000-4000-8000-000000000000",
      }),
      /Production catalog metadata changed/u,
    );

    await withTriggeredMutation(dbStore.userPath, "catalog_store_metadata", db => {
      db.prepare("UPDATE catalog_store_metadata SET value='wrong' WHERE key='store_id'").run();
    });
    await assert.rejects(probe(dbStore, nextTarget()), /Production catalog metadata changed/u);
    await resetUser();

    await withTriggeredMutation(dbStore.userPath, "catalog_store_metadata", db => {
      db.prepare("INSERT INTO catalog_store_metadata VALUES('unexpected','x')").run();
    });
    await assert.rejects(probe(dbStore, nextTarget()), /metadata row count changed/u);
    await resetUser();

    await withTriggeredMutation(dbStore.userPath, "catalog_reference_control", db => {
      db.exec("UPDATE catalog_reference_control SET store_id='00000000-0000-4000-8000-000000000000' WHERE id=1");
    });
    await assert.rejects(probe(dbStore, nextTarget()), /store identity changed/u);
    await resetUser();

    await withTriggeredMutation(dbStore.userPath, "catalog_store_components", db => {
      insertForged(db, "escaped", forgedRegistration("escaped", "components/escaped/../../escape.sqlite", 128));
    });
    await assert.rejects(probe(dbStore, nextTarget()), /Unsafe component path/u);
    await resetUser();

    await withTriggeredMutation(dbStore.userPath, "catalog_store_components", db => {
      insertForged(
        db,
        "unsafe-size",
        forgedRegistration("unsafe-size", "components/unsafe-size/catalog.sqlite", Number.MAX_SAFE_INTEGER + 1),
      );
    });
    await assert.rejects(probe(dbStore, nextTarget()), /Too big|invalid|unsafe|size|component/u);
    await resetUser();

    await withTriggeredMutation(dbStore.userPath, "catalog_store_components", db => {
      for (let index = 0; index < 10; index++) {
        const id = `extra-${index}`;
        insertForged(db, id, forgedRegistration(id, `components/${id}/catalog.sqlite`, 128));
      }
    });
    await assert.rejects(probe(dbStore, nextTarget()), /Unsupported production component count/u);
    await resetUser();

    for (const id of ["overflow-a", "overflow-b"]) {
      await mkdir(join(dbStore.components, id));
      await writeFile(join(dbStore.components, id, "catalog.sqlite"), "x");
    }
    await withTriggeredMutation(dbStore.userPath, "catalog_store_components", db => {
      for (const id of ["overflow-a", "overflow-b"])
        insertForged(db, id, forgedRegistration(id, `components/${id}/catalog.sqlite`, Number.MAX_SAFE_INTEGER));
    });
    await assert.rejects(probe(dbStore, nextTarget()), /exceeds supported range|overflow/u);
    await resetUser();

    const savedLegacy = fileStore.legacy + ".saved";
    await rename(fileStore.legacy, savedLegacy);
    try {
      await assert.rejects(probe(fileStore, nextTarget()), /missing|unsafe|ENOENT|no such file/u);
    } finally {
      await rename(savedLegacy, fileStore.legacy);
    }

    await rename(fileStore.legacy, savedLegacy);
    await mkdir(fileStore.legacy);
    try {
      await assert.rejects(probe(fileStore, nextTarget()), /regular|file|unsafe/u);
    } finally {
      await rm(fileStore.legacy, { recursive: true, force: true });
      await rename(savedLegacy, fileStore.legacy);
    }

    const components = join(dirname(fileStore.userPath), "components");
    const realComponents = join(dirname(fileStore.userPath), "components-real");
    await rename(components, realComponents);
    await symlink(realComponents, components, "junction");
    try {
      await assert.rejects(probe(fileStore, nextTarget()), /link|canonical|plain|unsafe/u);
    } finally {
      await unlink(components);
      await rename(realComponents, components);
    }

    await writeFile(fileStore.legacy + "-journal", "pending");
    try {
      await assert.rejects(probe(fileStore, nextTarget()), /journal|sidecar|unsafe|closed/u);
    } finally {
      await rm(fileStore.legacy + "-journal", { force: true });
    }

    await truncate(fileStore.legacy, 0);
    try {
      await assert.rejects(probe(fileStore, nextTarget()), /unsupported|unsafe|size/u);
    } finally {
      await copyFile(pristineLegacy, fileStore.legacy);
    }

    // Scoped instrumentation: the preliminary probe must not run the startup
    // user integrity check, while the actual backup must still run it.
    let fullUserChecks = 0;
    const originalPragma = Database.prototype.pragma;
    Database.prototype.pragma = function (this: Database.Database, ...args: unknown[]) {
      if (args[0] === "integrity_check" || args[0] === "foreign_key_check") fullUserChecks++;
      return (originalPragma as (...values: unknown[]) => unknown).apply(this, args);
    } as typeof Database.prototype.pragma;
    let beforeCorruption: Awaited<ReturnType<typeof probe>> | undefined;
    try {
      // A cached review must skip the database entirely: no pragma/integrity
      // call and no output, while still reporting fresh capacity.
      const cachedDestination = join(root, "cached-integrity-destination");
      await mkdir(cachedDestination);
      await store.reviewBackupDestination!(cachedDestination);
      assert.equal(reviewSources.at(-1), "worker", "Cache warm-up must use the worker");
      const checksBeforeCached = fullUserChecks;
      const cached = await store.reviewBackupDestination!(cachedDestination);
      assert.equal(reviewSources.at(-1), "cache", "Warm cache must avoid the worker");
      assert.equal(fullUserChecks, checksBeforeCached, "Cached review must not run user integrity checks");
      assert(cached.capacity.sufficient, "Cached review must still measure capacity");
      assert.deepEqual(await readdir(cachedDestination), [], "Cached review must not create output");

      const probeChecks = fullUserChecks;
      beforeCorruption = await probe(fileStore, nextTarget());
      assert.equal(fullUserChecks, probeChecks, "Preliminary review must not run full user integrity checks");
      const backupChecks = fullUserChecks;
      const instrumentedBackup = join(root, "instrumented-valid-backup");
      await createProductionCompositionBackup({
        userPath: fileStore.userPath,
        controls: fixture.handle.controls,
        legacy: fixture.handle.legacy,
        destinationDirectory: instrumentedBackup,
      });
      assert(fullUserChecks > backupChecks, "Actual backup must run full user integrity checks");
      await lstat(join(instrumentedBackup, "backup.json"));
    } finally {
      Database.prototype.pragma = originalPragma;
    }
    assert(beforeCorruption, "Preliminary review did not complete");

    // A same-size change can pass a size-only review. That review is not
    // integrity authority: the actual backup must still validate and refuse.
    const corrupted = await open(fileStore.legacy, "r+");
    try {
      const byte = Buffer.alloc(1);
      await corrupted.read(byte, 0, 1, 0);
      byte[0] = (byte[0] ?? 0) ^ 0xff;
      await corrupted.write(byte, 0, 1, 0);
    } finally {
      await corrupted.close();
    }
    const afterCorruption = await probe(fileStore, nextTarget());
    assert.equal(afterCorruption.sourceBytes, beforeCorruption.sourceBytes);
    const corruptBackup = join(root, "corrupt-backup");
    await assert.rejects(
      createProductionCompositionBackup({
        userPath: fileStore.userPath,
        controls: fixture.handle.controls,
        legacy: fixture.handle.legacy,
        destinationDirectory: corruptBackup,
      }),
      /hash|size|changed|mismatch|proof/u,
    );
    await assertAbsent(join(corruptBackup, "backup.json"));

    assert.deepEqual(await store.status(), before);
    return {
      storeSeal: true,
      replayRefused: true,
      concurrentUseRefused: true,
      expiryRefused: true,
      changedDirectoryRefused: true,
      linkedAndOverlappingRefused: true,
      unsafeDestinationClassesRefused: true,
      actualVerifiedBackup: true,
      closedOwnerRefused: true,
      statusPreserved: true,
      reviewCreatesNoTarget: true,
      preliminaryBounded: true,
      malformedReceiptRefused: true,
      controlRefused: true,
      pathEscapeRefused: true,
      unsupportedCountAndOverflowRefused: true,
      missingNonFileAndLinkedRefused: true,
      pendingCompanionRefused: true,
      unsafeSizeRefused: true,
      sizeOnlyReviewNotAuthority: true,
      preliminaryControlOnly: true,
      reviewCacheHit: true,
      reviewCacheInvalidation: true,
      reviewCapacityFresh: true,
      reviewAbortRetry: true,
      reviewCacheNoIntegrity: true,
    };
  } finally {
    store.close();
    if (linkCreated) await unlink(linked);
    const owned = relative(resolve(tmpdir()), resolve(root));
    assert(owned.startsWith("mtg-backup-review-") && !owned.includes(sep));
    await removeCommanderProfileSetupFixture(root);
  }
}

if (process.argv.includes(childFlag)) {
  // An unresolved proof cannot silently exit zero. Native URI mode is supplied
  // before the driver initializes, independently of the surrounding test worker.
  await proveReview().then(result => { process.stdout.write(JSON.stringify(result) + "\n"); }, error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  const { expect, it } = await import("vitest");
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")("proves bounded one-time backup review, concurrency, path refusal and real backup", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], { env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 180_000, maxBuffer: 2 * 1024 * 1024 });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const report = JSON.parse(result.stdout.trim());
    expect(Object.keys(report)).toHaveLength(26);
    expect(Object.values(report).every(value => value === true)).toBe(true);
  }, 200_000);
}
