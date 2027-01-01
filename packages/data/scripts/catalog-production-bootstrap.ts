// Explicit destination-only initialization; this checkpoint is not an application selector.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { constants, copyFile, lstat, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { z } from "zod";
import { sha256File } from "../src/backup.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { captureCatalogReferenceSnapshot } from "../src/catalog-reference-snapshot.js";
import { createCatalogDependencyResolver } from "../src/catalog-dependency-resolver.js";
import {
  catalogSequencesSha256,
  catalogTableDigest,
  createLegacyCatalogCache,
  legacyCatalogTables,
  type LegacyCatalogReceipt,
} from "../src/catalog-legacy-component.js";
import {
  type CatalogControlExtension,
  catalogSchemaSha256,
  installCatalogReferenceControl,
  productionStoreFormat,
  readCatalogReferenceToken,
  validateCatalogReferenceControl,
} from "../src/catalog-reference-control.js";
import {
  fullCatalogVerificationStamps,
  openImmutableCatalog,
  type VerifiedCatalogFileLease,
} from "../src/catalog-verified-files.js";
import {
  compactProductionExtension,
  productionActivationExtension,
  productionCompositionExtension,
  productionCompositionInventoryMetadataFor,
  productionCommanderFactsExtension,
  productionInventoryMetadata,
  productionRegisteredDecksFactsWishlistExtension,
  productionRegisteredDecksExtension,
} from "../src/catalog-production-activation.js";
import {
  absent,
  capacityForConversion,
  flush,
  guardWindowsDirectory,
  localConversionPath,
  plainPath,
  sealWindowsFile,
  unsealOwnedWindowsFile,
} from "./catalog-conversion-safety.js";
import {
  productionConversionManifest,
  verifyProductionConversion,
  type FirstRunConversion,
} from "./catalog-production-conversion.js";

const hash = catalogEvidenceSha256;
const checkpointFile = "initialization.json",
  markerFile = "initialization-input.json";
/** Pin the implementation closure, not just this orchestrator's bytes. */
async function implementationSha256(): Promise<string> {
  const entries: [string, string][] = [];
  async function tree(url: URL, prefix: string) {
    for (const name of (await readdir(url)).sort()) {
      const child = new URL(name, url),
        info = await lstat(child);
      assert(!info.isSymbolicLink(), "Bootstrap implementation traverses a link");
      if (info.isDirectory()) await tree(new URL(`${name}/`, url), `${prefix}${name}/`);
      else {
        assert(info.isFile(), "Unclassified bootstrap implementation input");
        entries.push([`${prefix}${name}`, await sha256File(fileURLToPath(child))]);
      }
    }
  }
  await tree(new URL("../src/", import.meta.url), "data/src/");
  await tree(new URL("../../shared/src/", import.meta.url), "shared/src/");
  for (const name of [
    "catalog-production-bootstrap.ts",
    "catalog-production-conversion.ts",
    "catalog-conversion-safety.ts",
    "catalog-migration-audit.ts",
    "catalog-migration-split-converter.ts",
  ])
    entries.push([name, await sha256File(fileURLToPath(new URL(name, import.meta.url)))]);
  entries.push(
    [
      "data/native/catalog-file-guard.cc",
      await sha256File(fileURLToPath(new URL("../native/catalog-file-guard.cc", import.meta.url))),
    ],
    ["pnpm-lock.yaml", await sha256File(fileURLToPath(new URL("../../../pnpm-lock.yaml", import.meta.url)))],
  );
  return hash(entries);
}
const markerSchema = z.strictObject({
  format: z.literal("mtg-tool-catalog-initialization-input-v1"),
  storeId: z.uuid(),
  controlFormat: z.enum([
    "legacy-activation-v1",
    "composition-v1",
    "composition-facts-v1",
    "composition-named-collections-registered-decks-v1",
    "composition-facts-named-collections-registered-decks-v1",
    "composition-compact-evidence-v2",
  ]),
  conversionManifestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  implementationSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  nodeVersion: z.string(),
  sqliteVersion: z.string(),
  emptyUserSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});
export interface ProductionCatalogBootstrapOptions {
  conversionDirectory: string;
  destinationDirectory: string;
  /** First run owns the projection and activates while its verified file lease is held. */
  firstRun?: {
    conversion: FirstRunConversion;
    activate(lease: VerifiedCatalogFileLease<object>): Promise<void>;
  };
  resume?: boolean;
  /** Explicit schema choice, pinned across interruption/resume. */
  composition?: boolean;
  commanderFacts?: boolean;
  /** Create an empty user store with the registered-deck facet; the catalog closure is retained. */
  empty?: boolean;
  /** Composition stores default to compact v2; only legacy-layout fixtures and upgrade inputs opt out. */
  evidenceLayout?: "compact-v2" | "legacy";
  signal?: AbortSignal;
  /** Offline interruption evidence only. */
  fault?: (
    point:
      | "after-copy-pending"
      | "after-copy"
      | "after-empty-user"
      | "after-controls"
      | "after-closure"
      | "before-publication"
      | "after-manifest-flush",
  ) => void;
}

/** Exact expected control DDL is derived from the guarded, reconciled original, not a stored self-report. */
function expectedControls(
  source: Database.Database,
  input: Parameters<typeof installCatalogReferenceControl>[1],
  extension: CatalogControlExtension,
) {
  const expected = new Database(":memory:");
  try {
    for (const type of ["table", "index", "trigger"])
      for (const row of source
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name",
        )
        .all(type) as { sql: string }[])
        expected.exec(row.sql);
    assert.equal(
      catalogSchemaSha256(expected),
      input.originSchemaSha256,
      "Original conversion schema cannot be reproduced exactly",
    );
    return installCatalogReferenceControl(expected, input, extension);
  } finally {
    expected.close();
  }
}

/** An empty store keeps the converted user schema but copies no user rows or migration metadata. */
function createEmptyUserDatabase(sourcePath: string, targetPath: string): void {
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  const target = new Database(targetPath);
  try {
    for (const table of ["app_metadata", "__drizzle_migrations"])
      assert(
        !source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
        `Converted user store contains unsupported ${table}`,
      );
    const userVersion = Number(source.pragma("user_version", { simple: true }));
    for (const object of source
      .prepare(
        `SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
          ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`,
      )
      .all() as { sql: string }[])
      target.exec(object.sql);
    target.pragma(`user_version=${userVersion}`);
    assert.equal(target.pragma("user_version", { simple: true }), userVersion, "Empty user version changed");
  } finally {
    target.close();
    source.close();
  }
}

/** Initializes the independent mutable copy and validates closure; activation integration follows this checkpoint. */
export async function initializeProductionCatalogStore(options: ProductionCatalogBootstrapOptions) {
  assert(!options.commanderFacts || options.composition, "Commander facts require a composition store");
  assert(!options.empty || options.composition, "An empty store requires the composition store format");
  assert(!options.empty || options.commanderFacts, "An empty store requires commander facts");
  assert(!options.firstRun || (options.empty && !options.resume), "First-run projection requires a fresh empty store");
  const firstRunConversion = options.firstRun?.conversion;
  const empty = options.empty === true;
  assert(
    options.composition || options.evidenceLayout === undefined || options.evidenceLayout === "legacy",
    "Compact evidence requires a composition store",
  );
  // New composition stores are compact v2 by default; legacy fixtures opt out to
  // keep the destination-only upgrade input (#863) constructible.
  const compact = options.composition === true && options.evidenceLayout !== "legacy";
  const baseExtension = empty
    ? options.commanderFacts
      ? productionRegisteredDecksFactsWishlistExtension
      : productionRegisteredDecksExtension
    : options.commanderFacts
      ? productionCommanderFactsExtension
      : options.composition
        ? productionCompositionExtension
        : productionActivationExtension;
  const extension = compact ? compactProductionExtension(baseExtension, 2) : baseExtension;
  const controlFormat = compact
    ? ("composition-compact-evidence-v2" as const)
    : empty
      ? options.commanderFacts
        ? ("composition-facts-named-collections-registered-decks-v1" as const)
        : ("composition-named-collections-registered-decks-v1" as const)
      : options.commanderFacts
        ? ("composition-facts-v1" as const)
        : options.composition
          ? ("composition-v1" as const)
          : ("legacy-activation-v1" as const);
  const source = localConversionPath(options.conversionDirectory),
    destination = localConversionPath(options.destinationDirectory);
  for (const [parent, child] of [
    [source, destination],
    [destination, source],
  ]) {
    const path = relative(parent!, child!);
    assert(path === ".." || path.startsWith(`..${sep}`) || /^[A-Za-z]:/u.test(path), "Bootstrap paths cannot overlap");
  }
  await plainPath(dirname(destination), "directory");
  options.signal?.throwIfAborted();
  const manifestSha256 = await sha256File(join(source, productionConversionManifest));
  // Guard both source components throughout verification and copying; input files remain sealed.
  const inputGuards: ReturnType<typeof openCatalogFileGuard>[] = [];
  let owner: Database.Database | undefined, user: Database.Database | undefined;
  let cache: ReturnType<typeof createLegacyCatalogCache> | undefined;
  let lease: Awaited<ReturnType<ReturnType<typeof createLegacyCatalogCache>["acquire"]>> | undefined;
  try {
    inputGuards.push(openCatalogFileGuard(join(source, productionConversionManifest)));
    if (!firstRunConversion) inputGuards.push(openCatalogFileGuard(join(source, "legacy-catalog.sqlite")));
    inputGuards.push(openCatalogFileGuard(join(source, "user.sqlite")));
    const original = firstRunConversion ?? await verifyProductionConversion(source);
    if (firstRunConversion) {
      assert.deepEqual(JSON.parse(await readFile(join(source, productionConversionManifest), "utf8")), original);
      assert.equal(await sha256File(join(source, original.user.file)), original.user.sha256, "Empty user template changed");
    }
    assert.equal(
      await sha256File(join(source, productionConversionManifest)),
      manifestSha256,
      "Conversion manifest changed",
    );
    await capacityForConversion(destination, original.catalog.sizeBytes + original.user.sizeBytes);
    const runtime = new Database(":memory:");
    let sqliteVersion: string;
    try {
      sqliteVersion = String(runtime.prepare("SELECT sqlite_version()").pluck().get());
    } finally {
      runtime.close();
    }
    const pins = {
      controlFormat,
      conversionManifestSha256: manifestSha256,
      implementationSha256: await implementationSha256(),
      nodeVersion: process.versions.node,
      sqliteVersion,
    };
    let marker: z.infer<typeof markerSchema>;
    if (options.resume) {
      await plainPath(destination, "directory");
      await plainPath(join(destination, markerFile), "file");
      marker = markerSchema.parse(JSON.parse(await readFile(join(destination, markerFile), "utf8")));
      assert.deepEqual(
        { ...marker, storeId: undefined, format: undefined, emptyUserSha256: undefined },
        { ...pins, storeId: undefined, format: undefined, emptyUserSha256: undefined },
        "Bootstrap input/runtime/implementation changed",
      );
      if (empty) assert(marker.emptyUserSha256, "Empty-store marker is missing its user hash");
    } else {
      await absent(destination);
      try {
        await mkdir(destination);
        let emptyUserSha256: string | undefined;
        if (empty) {
          const emptyUserPath = join(destination, "user.sqlite");
          createEmptyUserDatabase(join(source, original.user.file), emptyUserPath);
          const probe = new Database(emptyUserPath, { readonly: true, fileMustExist: true });
          try {
            assert.equal(catalogSchemaSha256(probe), original.user.schemaSha256, "Empty user schema differs from the retained conversion");
          } finally {
            probe.close();
          }
          emptyUserSha256 = await sha256File(emptyUserPath);
          options.fault?.("after-empty-user");
        }
        marker = markerSchema.parse({
          format: "mtg-tool-catalog-initialization-input-v1",
          storeId: randomUUID(),
          ...pins,
          ...(emptyUserSha256 ? { emptyUserSha256 } : {}),
        });
        await writeFile(join(destination, markerFile), JSON.stringify(marker) + "\n", { flag: "wx" });
        await flush(join(destination, markerFile));
      } catch (error) {
        if (empty) await rm(destination, { recursive: true, force: true });
        throw error;
      }
    }
    const known = new Set([
      markerFile,
      checkpointFile,
      checkpointFile + ".pending",
      "initialization-owner.sqlite",
      "initialization-owner.sqlite-journal",
      "user.sqlite",
      "user.sqlite.copy-pending",
      "user.sqlite-journal",
      "user.sqlite-wal",
      "user.sqlite-shm",
      "components",
    ]);
    for (const name of await readdir(destination)) {
      assert(known.has(name), "Unknown bootstrap destination content");
      await plainPath(join(destination, name), name === "components" ? "directory" : "file");
    }
    owner = new Database(join(destination, "initialization-owner.sqlite"));
    owner.pragma("busy_timeout=0");
    owner.exec("BEGIN IMMEDIATE");
    await absent(join(destination, checkpointFile));
    const componentDirectory = join(destination, "components");
    await mkdir(componentDirectory).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    await plainPath(componentDirectory, "directory");
    for (const name of await readdir(componentDirectory)) {
      assert(
        ["legacy-catalog.sqlite", "legacy-catalog.sqlite.copy-pending"].includes(name),
        "Unknown bootstrap component",
      );
      await plainPath(join(componentDirectory, name), "file");
    }
    const catalogPath = join(componentDirectory, "legacy-catalog.sqlite"),
      userPath = join(destination, "user.sqlite");
    async function copyIfAbsent(from: string, to: string, expected: string) {
      try {
        await plainPath(to, "file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const pending = to + ".copy-pending";
        try {
          await plainPath(pending, "file");
          // This unpublished scratch file belongs to the pinned initialization, never a user source.
          if ((await sha256File(pending)) !== expected) await unlink(pending);
        } catch (pendingError) {
          if ((pendingError as NodeJS.ErrnoException).code !== "ENOENT") throw pendingError;
        }
        try {
          await plainPath(pending, "file");
        } catch (pendingError) {
          if ((pendingError as NodeJS.ErrnoException).code !== "ENOENT") throw pendingError;
          await copyFile(from, pending, constants.COPYFILE_EXCL);
          await flush(pending);
        }
        assert.equal(await sha256File(pending), expected, "Bootstrap pending copy changed");
        options.fault?.("after-copy-pending");
        options.signal?.throwIfAborted();
        await rename(pending, to);
      }
      assert.equal(await sha256File(to), expected, "Bootstrap copy hash mismatch; torn copy remains unpublished");
    }
    const inputCatalog = join(source, original.catalog.file);
    if (firstRunConversion) {
      // The only copy is attempt-owned. The final sealed file is hashed and verified below.
      await plainPath(inputCatalog, "file");
      await absent(catalogPath);
      try {
        await rename(inputCatalog, catalogPath);
      } catch (error) {
        // Windows can permit reads while an incidental handle blocks renaming the source.
        if (!["EACCES", "EPERM", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await copyFile(inputCatalog, catalogPath, constants.COPYFILE_EXCL);
      }
    } else await copyIfAbsent(inputCatalog, catalogPath, original.catalog.sha256);
    let alreadyControlled = false;
    let userExists = true;
    try {
      await plainPath(userPath, "file");
      const probe = new Database(userPath, { readonly: true, fileMustExist: true });
      try {
        alreadyControlled = !!probe.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_reference_control'").get();
      } finally {
        probe.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      userExists = false;
    }
    if (empty) {
      if (!userExists) {
        createEmptyUserDatabase(join(source, original.user.file), userPath);
        assert.equal(await sha256File(userPath), marker.emptyUserSha256, "Recreated empty-store user differs");
      } else if (!alreadyControlled) {
        assert.equal(await sha256File(userPath), marker.emptyUserSha256, "Empty-store user file changed before activation");
      }
    } else if (!alreadyControlled) await copyIfAbsent(join(source, original.user.file), userPath, original.user.sha256);
    options.fault?.("after-copy");
    options.signal?.throwIfAborted();
    const sourceUser = new Database(join(source, original.user.file), { readonly: true, fileMustExist: true });
    const controlInput = {
      storeId: marker.storeId,
      originUserSha256: empty ? marker.emptyUserSha256! : original.user.sha256,
      originSchemaSha256: original.user.schemaSha256,
      initialGate: "blocked" as const,
    };
    const controlIdentity = (() => {
      try {
        return expectedControls(sourceUser, controlInput, extension);
      } finally {
        sourceUser.close();
      }
    })();
    // Only this newly copied user file is made writable. The original conversion remains sealed.
    unsealOwnedWindowsFile(userPath);
    user = new Database(userPath);
    user.pragma("journal_mode=WAL");
    user.pragma("synchronous=FULL");
    if (!alreadyControlled) {
      assert.deepEqual(installCatalogReferenceControl(user, controlInput, extension), controlIdentity);
    } else validateCatalogReferenceControl(user, controlIdentity, extension);
    const token = readCatalogReferenceToken(user);
    assert.equal(
      token.gateState,
      "blocked",
      "Initialization cannot expose ordinary writers before activation integration",
    );
    assert.equal(token.referenceEpoch, "0", "Initialized user history changed before publication");
    for (const report of [
      ...original.reconciliation.filter(
        (row) => !legacyCatalogTables.includes(row.table as (typeof legacyCatalogTables)[number]),
      ),
      ...original.registries,
    ]) {
      const digest = catalogTableDigest(user, report.table);
      if (empty) assert.equal(digest.rows, 0, "Empty store preserved user rows");
      else assert.deepEqual(digest, report, "Bootstrap user preservation failed");
    }
    if (!empty)
      assert.equal(catalogSequencesSha256(user), original.sequences.user, "Bootstrap user sequences changed");
    options.fault?.("after-controls");
    options.signal?.throwIfAborted();
    const receipt: LegacyCatalogReceipt = {
      identity: {
        path: catalogPath,
        format: original.format,
        schemaVersion: 1,
        normalizationVersion: "preserved-schema-15",
        runtimeVersion: `${pins.nodeVersion}/${pins.sqliteVersion}`,
        sourceManifestSha256: manifestSha256,
        sha256: original.catalog.sha256,
        sizeBytes: original.catalog.sizeBytes,
      },
      schemaSha256: original.catalog.schemaSha256,
      originDatabaseSha256: original.input.databaseSha256,
      sourceSnapshotIds: original.input.sourceSnapshotIds,
      rows: original.reconciliation.filter((row) =>
        legacyCatalogTables.includes(row.table as (typeof legacyCatalogTables)[number]),
      ),
      sequencesSha256: original.sequences.catalog,
    };
    unsealOwnedWindowsFile(catalogPath);
    await sealWindowsFile(catalogPath);
    await guardWindowsDirectory(componentDirectory);
    cache = createLegacyCatalogCache(receipt, firstRunConversion
      ? { stamps: fullCatalogVerificationStamps(catalogPath) }
      : undefined);
    lease = await cache.acquire(receipt.identity);
    const metadata = options.composition
      ? productionCompositionInventoryMetadataFor(user!)
      : productionInventoryMetadata;
    const inventory = user.transaction(() => captureCatalogReferenceSnapshot(user!, metadata))();
    const closure = (() => {
      try {
        const catalog = openImmutableCatalog(lease!);
        try {
          inventory.map(createCatalogDependencyResolver(catalog.sqlite, "legacy-baseline"), false);
        } finally {
          catalog.close();
        }
        return {
          inventorySha256: inventory.inventorySha256,
          mappingsSha256: inventory.mappingsSha256,
          requirements: inventory.requirementsCount,
          unresolvedReferences: inventory.unconstrainedReferencesCount,
        };
      } finally {
        inventory.close();
      }
    })();
    options.fault?.("after-closure");
    options.signal?.throwIfAborted();
    const checkpoint = {
      format: productionStoreFormat,
      controlFormat,
      stage: "initialized-pending-legacy-activation",
      selectable: false,
      storeId: marker.storeId,
      originConversionManifestSha256: manifestSha256,
      controls: controlIdentity,
      userFile: "user.sqlite",
      legacy: { ...receipt, identity: { ...receipt.identity, path: "components/legacy-catalog.sqlite" } },
      initialReferenceToken: token,
      ...closure,
      limits: [
        "no-application-selection-changed",
        "legacy-activation-smoke-required",
        "production-candidate-application-integration-required",
      ],
    };
    options.fault?.("before-publication");
    options.signal?.throwIfAborted();
    for (const guard of inputGuards) guard.assertHeld();
    assert.equal(await sha256File(join(source, productionConversionManifest)), manifestSha256);
    const pending = join(destination, checkpointFile + ".pending");
    try {
      await plainPath(pending, "file");
      assert.deepEqual(
        JSON.parse(await readFile(pending, "utf8")),
        checkpoint,
        "Interrupted initialization manifest changed",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await writeFile(pending, JSON.stringify(checkpoint, null, 2) + "\n", { flag: "wx" });
    }
    await flush(pending);
    options.fault?.("after-manifest-flush");
    options.signal?.throwIfAborted();
    await rename(pending, join(destination, checkpointFile));
    if (options.firstRun) {
      user.close();
      user = undefined;
      await options.firstRun.activate(lease);
    }
    return checkpoint;
  } finally {
    user?.close();
    lease?.release();
    cache?.close();
    if (owner) {
      if (owner.inTransaction) owner.exec("ROLLBACK");
      owner.close();
    }
    for (const guard of inputGuards) guard.close();
  }
}
