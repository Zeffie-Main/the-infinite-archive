// Production-format legacy closure only. No application selector or synthetic format authority.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { constants, copyFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import Database from "better-sqlite3";
import { sha256File } from "../src/backup.js";
import { captureCatalogReferenceSnapshot } from "../src/catalog-reference-snapshot.js";
import { createCatalogDependencyResolver, type CatalogDependencyProof } from "../src/catalog-dependency-resolver.js";
import { openCatalogFileGuard, type CatalogFileGuard } from "../src/catalog-file-guard.js";
import {
  catalogSequencesSha256,
  catalogTableDigest,
  createLegacyCatalogCache,
  legacyCatalogRegistrationReceipt,
  type LegacyCatalogReceipt,
} from "../src/catalog-legacy-component.js";
import {
  productionActivationExtension,
  productionInventoryMetadata,
  readProductionActivationSnapshot,
  readProductionDependencyEvidence,
} from "../src/catalog-production-activation.js";
import {
  catalogRegistryTables,
  catalogUserTables,
  validateCatalogReferenceControl,
  type CatalogReferenceControlIdentity,
} from "../src/catalog-reference-control.js";
import {
  immutableCatalogUri,
  openImmutableCatalog,
  type VerifiedCatalogFileLease,
} from "../src/catalog-verified-files.js";
import {
  absent,
  capacityForConversion,
  flush,
  guardWindowsDirectory,
  localConversionPath,
  plainPath,
  sealWindowsOwnedOutputFile,
  unsealOwnedWindowsFile,
} from "./catalog-conversion-safety.js";

const format = "mtg-tool-catalog-backup-v1",
  manifestFile = "backup.json";
const hash = catalogEvidenceSha256;
interface Authority {
  controls: CatalogReferenceControlIdentity;
  legacy: LegacyCatalogReceipt;
}
interface BackupOptions extends Authority {
  userPath: string;
  destinationDirectory: string;
  signal?: AbortSignal;
  /** Offline interruption/concurrency evidence only. */
  fault?: (point: "after-user-copy" | "after-component-copy" | "before-publication" | "after-manifest-flush") => void;
}
function separate(source: string, destination: string) {
  for (const [parent, child] of [
    [source, destination],
    [destination, source],
  ]) {
    const path = relative(parent!, child!);
    assert(
      path === ".." || path.startsWith(`..${sep}`) || /^[A-Za-z]:/u.test(path),
      "Backup/restore paths cannot overlap",
    );
  }
}
async function closed(path: string) {
  await plainPath(path, "file");
  for (const suffix of ["-wal", "-shm", "-journal"]) await absent(path + suffix);
}
function remap(receipt: LegacyCatalogReceipt, directory: string): LegacyCatalogReceipt {
  return {
    ...structuredClone(receipt),
    identity: { ...receipt.identity, path: join(directory, "components/legacy-catalog.sqlite") },
  };
}

/** Reconcile the copied WAL snapshot, not an earlier source token. All retained legacy history is included. */
function inspectUser(
  db: Database.Database,
  authority: Authority,
  proof: VerifiedCatalogFileLease<{
    sourceSnapshotIds: readonly string[];
    heads: readonly { provider: string; feed: string; source_snapshot_id: string }[];
  }>,
) {
  validateCatalogReferenceControl(db, authority.controls, productionActivationExtension);
  const snapshot = readProductionActivationSnapshot(db);
  const inventory = captureCatalogReferenceSnapshot(db, productionInventoryMetadata);
  try {
    const catalog = openImmutableCatalog(proof);
    try {
      const resolver = createCatalogDependencyResolver(catalog.sqlite, "legacy-baseline");
      inventory.map(resolver, false);
      const registered = legacyCatalogRegistrationReceipt(authority.legacy);
      const components = db.prepare("SELECT * FROM catalog_store_components ORDER BY generation_id").all();
      if (components.length === 0)
        assert.equal(snapshot.head.state, "unselected", "Selected backup has no registered component");
      else
        assert.deepEqual(
          components,
          [
            {
              generation_id: "legacy-baseline",
              receipt_json: JSON.stringify(registered),
              receipt_sha256: hash(registered),
            },
          ],
          "Backup component registry changed",
        );
      // Cancelled/prepared sets are also immutable recovery evidence. Validate their actual keys and provenance.
      for (const set of db.prepare("SELECT * FROM catalog_dependency_sets ORDER BY set_id").iterate() as Iterable<{
        set_id: string;
        generation_id: string;
        source_snapshot_id: string;
        mappings_count: number;
        mappings_sha256: string;
      }>) {
        assert.equal(set.generation_id, "legacy-baseline", "Unsupported production backup component");
        assert(
          proof.evidence.heads.some((head) => head.source_snapshot_id === set.source_snapshot_id),
          "Backup set source changed",
        );
        const digest = createHash("sha256").update("[");
        let count = 0;
        for (const row of readProductionDependencyEvidence(db, set.set_id) as Iterable<{
          family: CatalogDependencyProof["family"];
          key_json: string;
          evidence_json: string;
        }>) {
          const actual = JSON.parse(row.evidence_json) as CatalogDependencyProof;
          const expected = resolver([{ family: row.family, key: JSON.parse(row.key_json) as (string | number)[] }])[0]!;
          assert.deepEqual(actual, expected, "Backup dependency evidence changed");
          if (count++) digest.update(",");
          digest.update(JSON.stringify(actual));
        }
        digest.update("]");
        assert.equal(count, set.mappings_count);
        assert.equal(digest.digest("hex"), set.mappings_sha256);
      }
      assert.deepEqual(
        db
          .prepare(`SELECT source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
      provider_updated_reason,retrieved_at,content_sha256,source_schema FROM catalog_sources ORDER BY source_snapshot_id`)
          .all(),
        catalog.sqlite
          .prepare(`SELECT id source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
      provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots ORDER BY id`)
          .all(),
        "Backup source provenance changed",
      );
      return {
        snapshot,
        inventorySha256: inventory.inventorySha256,
        mappingsSha256: inventory.mappingsSha256,
        requirements: inventory.requirementsCount,
        rows: [...catalogUserTables, ...catalogRegistryTables, ...productionInventoryMetadata].map((table) =>
          catalogTableDigest(db, table),
        ),
        sequencesSha256: catalogSequencesSha256(db),
      };
    } finally {
      catalog.close();
    }
  } finally {
    inventory.close();
  }
}
type UserReport = ReturnType<typeof inspectUser>;
interface BackupManifest {
  format: typeof format;
  controls: CatalogReferenceControlIdentity;
  legacy: LegacyCatalogReceipt;
  userFile: "user.sqlite";
  userSha256: string;
  userSizeBytes: number;
  user: UserReport;
}
function openClosedUser(path: string, guard: CatalogFileGuard) {
  guard.assertHeld();
  const db = new Database(immutableCatalogUri(path), { readonly: true, fileMustExist: true });
  try {
    const file = (db.pragma("database_list") as { name: string; file: string }[]).find(
      (row) => row.name === "main",
    )?.file;
    assert.equal(
      file?.toLowerCase(),
      path.toLowerCase(),
      "Backup requires immutable URI support before native initialization",
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Snapshot through SQLite's online backup while a native lease retains the entire immutable closure. */
export async function createProductionLegacyBackup(options: BackupOptions): Promise<BackupManifest> {
  const destination = localConversionPath(options.destinationDirectory),
    userPath = localConversionPath(options.userPath);
  separate(dirname(userPath), destination);
  separate(dirname(dirname(options.legacy.identity.path)), destination);
  await plainPath(dirname(destination), "directory");
  await absent(destination);
  await plainPath(userPath, "file");
  options.signal?.throwIfAborted();
  const cache = createLegacyCatalogCache(options.legacy);
  let proof: Awaited<ReturnType<typeof cache.acquire>> | undefined, source: Database.Database | undefined;
  let copiedCache: ReturnType<typeof createLegacyCatalogCache> | undefined;
  let copiedProof: Awaited<ReturnType<typeof cache.acquire>> | undefined, copiedUserGuard: CatalogFileGuard | undefined;
  try {
    proof = await cache.acquire(options.legacy.identity);
    source = new Database(userPath, { fileMustExist: true });
    validateCatalogReferenceControl(source, options.controls, productionActivationExtension);
    await capacityForConversion(
      destination,
      (await plainPath(userPath, "file")).size + options.legacy.identity.sizeBytes,
    );
    await mkdir(destination);
    await mkdir(join(destination, "components"));
    const copiedUser = join(destination, "user.sqlite"),
      pendingUser = copiedUser + ".pending";
    await source.backup(pendingUser);
    options.fault?.("after-user-copy");
    options.signal?.throwIfAborted();
    const copied = new Database(pendingUser, { fileMustExist: true });
    let user: UserReport;
    try {
      user = inspectUser(copied, options, proof);
      copied.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      copied.close();
    }
    await closed(pendingUser);
    await flush(pendingUser);
    await rename(pendingUser, copiedUser);
    const catalogPath = join(destination, "components/legacy-catalog.sqlite");
    await copyFile(options.legacy.identity.path, catalogPath, constants.COPYFILE_EXCL);
    await flush(catalogPath);
    proof.assertHeld();
    assert.equal(await sha256File(catalogPath), options.legacy.identity.sha256);
    options.fault?.("after-component-copy");
    options.signal?.throwIfAborted();
    const manifest: BackupManifest = {
      format,
      controls: structuredClone(options.controls),
      legacy: legacyCatalogRegistrationReceipt(options.legacy),
      userFile: "user.sqlite",
      userSha256: await sha256File(copiedUser),
      userSizeBytes: (await plainPath(copiedUser, "file")).size,
      user,
    };
    await sealWindowsOwnedOutputFile(copiedUser);
    await sealWindowsOwnedOutputFile(catalogPath);
    await guardWindowsDirectory(join(destination, "components"));
    copiedCache = createLegacyCatalogCache(remap(options.legacy, destination));
    copiedProof = await copiedCache.acquire(remap(options.legacy, destination).identity);
    copiedUserGuard = openCatalogFileGuard(copiedUser);
    await closed(copiedUser);
    assert.equal(await sha256File(copiedUser), manifest.userSha256);
    const independent = openClosedUser(copiedUser, copiedUserGuard);
    try {
      assert.deepEqual(
        inspectUser(independent, options, copiedProof),
        user,
        "Copied backup closure changed before publication",
      );
    } finally {
      independent.close();
    }
    options.fault?.("before-publication");
    options.signal?.throwIfAborted();
    const pending = join(destination, manifestFile + ".pending");
    await writeFile(pending, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    await flush(pending);
    options.fault?.("after-manifest-flush");
    options.signal?.throwIfAborted();
    proof.assertHeld();
    await rename(pending, join(destination, manifestFile));
    return manifest;
  } finally {
    source?.close();
    proof?.release();
    cache.close();
    copiedProof?.release();
    copiedCache?.close();
    copiedUserGuard?.close();
  }
}

/** Expected owner identities remain external authorities; a manifest cannot authorize arbitrary schemas or component formats. */
export async function verifyProductionLegacyBackup(directory: string, authority: Authority): Promise<BackupManifest> {
  const root = localConversionPath(directory);
  await plainPath(root, "directory");
  assert.deepEqual(
    (await readdir(root)).sort(),
    [manifestFile, "components", "user.sqlite"].sort(),
    "Unclassified backup files",
  );
  await plainPath(join(root, "components"), "directory");
  assert.deepEqual(
    await readdir(join(root, "components")),
    ["legacy-catalog.sqlite"],
    "Unclassified backup components",
  );
  const manifestPath = join(root, manifestFile);
  await plainPath(manifestPath, "file");
  const guard = openCatalogFileGuard(manifestPath);
  let userGuard: CatalogFileGuard | undefined;
  const receipt = remap(authority.legacy, root),
    cache = createLegacyCatalogCache(receipt);
  let proof: Awaited<ReturnType<typeof cache.acquire>> | undefined;
  try {
    const body = JSON.parse(await readFile(manifestPath, "utf8")) as BackupManifest;
    assert.equal(body.format, format, "Unsupported production backup format");
    assert.equal(body.userFile, "user.sqlite", "Unsafe backup user path");
    assert.deepEqual(body.controls, authority.controls, "Backup control authority changed");
    assert.deepEqual(
      body.legacy,
      legacyCatalogRegistrationReceipt(authority.legacy),
      "Backup component authority changed",
    );
    const path = join(root, "user.sqlite");
    userGuard = openCatalogFileGuard(path);
    await closed(path);
    assert.equal(await sha256File(path), body.userSha256, "Backup user hash changed");
    assert.equal((await plainPath(path, "file")).size, body.userSizeBytes, "Backup user size changed");
    proof = await cache.acquire(receipt.identity);
    const db = openClosedUser(path, userGuard);
    try {
      const expected = {
        format,
        controls: authority.controls,
        legacy: legacyCatalogRegistrationReceipt(authority.legacy),
        userFile: "user.sqlite",
        userSha256: body.userSha256,
        userSizeBytes: body.userSizeBytes,
        user: inspectUser(db, authority, proof),
      };
      assert.deepEqual(body, expected, "Backup control/history/closure reconciliation failed");
    } finally {
      db.close();
    }
    userGuard.assertHeld();
    proof.assertHeld();
    guard.assertHeld();
    return body;
  } finally {
    proof?.release();
    cache.close();
    userGuard?.close();
    guard.close();
  }
}

/** Restore into an absent independent mutable store; pending/blocked state is preserved for owner recovery. */
export async function restoreProductionLegacyBackup(
  options: Authority & {
    backupDirectory: string;
    destinationDirectory: string;
    signal?: AbortSignal;
    fault?: (point: "after-user-copy" | "after-component-copy" | "before-publication") => void;
  },
) {
  const source = localConversionPath(options.backupDirectory),
    destination = localConversionPath(options.destinationDirectory);
  separate(source, destination);
  await plainPath(dirname(destination), "directory");
  await absent(destination);
  const guards: CatalogFileGuard[] = [];
  try {
    for (const file of [manifestFile, "user.sqlite", "components/legacy-catalog.sqlite"])
      guards.push(openCatalogFileGuard(join(source, file)));
    const manifest = await verifyProductionLegacyBackup(source, options);
    options.signal?.throwIfAborted();
    await capacityForConversion(destination, manifest.userSizeBytes + manifest.legacy.identity.sizeBytes);
    await mkdir(destination);
    await mkdir(join(destination, "components"));
    const userPath = join(destination, "user.sqlite"),
      receipt = remap(options.legacy, destination);
    await copyFile(join(source, "user.sqlite"), userPath, constants.COPYFILE_EXCL);
    await flush(userPath);
    assert.equal(await sha256File(userPath), manifest.userSha256);
    options.fault?.("after-user-copy");
    options.signal?.throwIfAborted();
    await copyFile(join(source, "components/legacy-catalog.sqlite"), receipt.identity.path, constants.COPYFILE_EXCL);
    await flush(receipt.identity.path);
    assert.equal(await sha256File(receipt.identity.path), receipt.identity.sha256);
    options.fault?.("after-component-copy");
    options.signal?.throwIfAborted();
    unsealOwnedWindowsFile(userPath);
    await sealWindowsOwnedOutputFile(receipt.identity.path);
    await guardWindowsDirectory(join(destination, "components"));
    const cache = createLegacyCatalogCache(receipt);
    let proof: Awaited<ReturnType<typeof cache.acquire>> | undefined, user: Database.Database | undefined;
    try {
      proof = await cache.acquire(receipt.identity);
      user = new Database(userPath);
      assert.deepEqual(inspectUser(user, options, proof), manifest.user, "Restored mutable user history changed");
      user.pragma("journal_mode=WAL");
      user.pragma("synchronous=FULL");
    } finally {
      user?.close();
      proof?.release();
      cache.close();
    }
    const checkpoint = {
      format: options.controls.format,
      stage: "restored-awaiting-application-selection",
      selectable: false,
      controls: options.controls,
      userFile: "user.sqlite",
      legacy: legacyCatalogRegistrationReceipt(receipt),
      snapshot: manifest.user.snapshot,
    };
    options.fault?.("before-publication");
    options.signal?.throwIfAborted();
    for (const guard of guards) guard.assertHeld();
    const pending = join(destination, "restoration.json.pending");
    await writeFile(pending, JSON.stringify(checkpoint, null, 2) + "\n", { flag: "wx" });
    await flush(pending);
    await rename(pending, join(destination, "restoration.json"));
    return { ...checkpoint, userPath, receipt };
  } finally {
    for (const guard of guards) guard.close();
  }
}
