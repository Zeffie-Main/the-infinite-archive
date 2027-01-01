// Synthetic-only bundle backup/restore for experimental split schema-15 fixtures.
// This is not a production backup command, application opener, or cutover mechanism.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  constants,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import Database from "better-sqlite3";
import { assertDatabaseIntegrity, sha256File } from "../src/backup.js";
import {
  readSplitConversionManifest,
  type SplitConversionManifest,
  splitCatalogFileName,
  splitConversionFormat,
  splitConversionManifestName,
  splitUserFileName,
} from "./catalog-migration-split-converter.js";

export const splitBundleFormat = "mtg-tool-synthetic-catalog-bundle-v1";
export const splitBundleFormatVersion = 1;
export const splitBundleManifestName = "bundle-manifest.json";
export const splitBundleUserPath = "components/user.sqlite";
export const splitBundleCatalogPath = "components/legacy-catalog.sqlite";

const unavailableEpochReason = "not-modeled-before-prepared-dependency-and-epoch-gate";
const allowedComponentPaths = new Set([splitBundleUserPath, splitBundleCatalogPath]);
const hashPattern = /^[0-9a-f]{64}$/u;

interface UnavailableEpoch {
  state: "unavailable";
  reason: typeof unavailableEpochReason;
}

interface ComponentDescriptor {
  path: string;
  sha256: string;
  sizeBytes: number;
  schemaKind: string;
}

interface CopiedUserHeads {
  collectionSources: Array<{ sourceNamespace: string; snapshotId: string }>;
  decks: Array<{ deckId: string; versionId: string }>;
  commanderRulesProfiles: Array<{ format: string; profileId: string }>;
}

export interface SyntheticSplitBundleManifest {
  format: typeof splitBundleFormat;
  formatVersion: typeof splitBundleFormatVersion;
  bundleId: string;
  createdAt: string;
  testedScope: "synthetic-only-split-bundle";
  engine: {
    sqliteVersion: string;
    splitConversionFormat: typeof splitConversionFormat;
  };
  origin: {
    databaseSchemaVersion: 15;
    databaseSha256: string;
    conversionManifestSha256: string;
  };
  controlState: {
    copiedCatalogHeads: Array<{
      provider: string;
      feed: string;
      componentId: "legacy-baseline";
      sourceSnapshotId: string;
    }>;
    referenceEpoch: UnavailableEpoch;
    activationSequence: UnavailableEpoch;
  };
  user: ComponentDescriptor & {
    role: "mutable-user";
    sourceSnapshotIds: string[];
    copiedHeads: CopiedUserHeads;
  };
  catalogComponents: Array<ComponentDescriptor & {
    componentId: "legacy-baseline";
    componentKind: "legacy-baseline";
    sourceSnapshotIds: string[];
    sourceSchemas: string[];
  }>;
  dependencyClosure: {
    complete: true;
    componentIds: ["legacy-baseline"];
    sourceSnapshotIds: string[];
    reasons: string[];
  };
  profileSchemaVersions: number[];
  factSchemaVersions: number[];
  validation: {
    integrity: "ok";
    foreignKeys: "ok";
    crossFileIdentity: "ok";
    publicationState: "complete";
  };
}

export interface SplitBundleTestHooks {
  copyComponent?: (source: string, destination: string, relativePath: string) => Promise<void>;
  afterComponentCopy?: (relativePath: string, destinationDirectory: string) => void | Promise<void>;
  beforeManifestWrite?: (destinationDirectory: string) => void | Promise<void>;
}

interface SplitStoreInspection {
  sqliteVersion: string;
  sourceSnapshotIds: string[];
  sourceSchemas: string[];
  copiedCatalogHeads: SyntheticSplitBundleManifest["controlState"]["copiedCatalogHeads"];
  profileSchemaVersions: number[];
  factSchemaVersions: number[];
  dependencyReasons: string[];
  originDatabaseSha256: string;
  copiedUserHeads: CopiedUserHeads;
}

const canonicalRows = (rows: unknown[]): string[] => rows.map(row => JSON.stringify(row)).sort();

function assertPlainObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  assert(value && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
}

function assertString(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && value.length > 0, `${label} must be a non-empty string`);
}

function assertHash(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && hashPattern.test(value), `${label} must be a lowercase SHA-256`);
}

function assertInteger(value: unknown, label: string): asserts value is number {
  assert(Number.isSafeInteger(value) && Number(value) >= 0, `${label} must be a nonnegative safe integer`);
}

function assertSortedUniqueStrings(value: unknown, label: string): asserts value is string[] {
  assert(Array.isArray(value) && value.every(item => typeof item === "string" && item.length > 0), `${label} must be a string array`);
  assert.deepEqual(value, [...new Set(value)].sort(), `${label} must be sorted and unique`);
}

function assertSortedUniqueIntegers(value: unknown, label: string): asserts value is number[] {
  assert(Array.isArray(value) && value.every(item => Number.isSafeInteger(item) && item >= 0), `${label} must be an integer array`);
  assert.deepEqual(value, [...new Set(value)].sort((left, right) => left - right), `${label} must be sorted and unique`);
}

function assertCopiedUserHeads(value: unknown): asserts value is CopiedUserHeads {
  assertPlainObject(value, "user.copiedHeads");
  const definitions = [
    ["collectionSources", "sourceNamespace", "snapshotId"],
    ["decks", "deckId", "versionId"],
    ["commanderRulesProfiles", "format", "profileId"],
  ] as const;
  for (const [group, key, target] of definitions) {
    const rows: unknown = value[group];
    assert(Array.isArray(rows), `user.copiedHeads.${group} must be an array`);
    for (const [index, row] of rows.entries()) {
      assertPlainObject(row, `user.copiedHeads.${group}[${index}]`);
      assertString(row[key], `user.copiedHeads.${group}[${index}].${key}`);
      assertString(row[target], `user.copiedHeads.${group}[${index}].${target}`);
    }
    assert.deepEqual(rows, [...rows].sort((left, right) => left[key].localeCompare(right[key])), `user.copiedHeads.${group} must be sorted`);
    assert.equal(new Set(rows.map(row => row[key])).size, rows.length, `user.copiedHeads.${group} has duplicate keys`);
  }
}

export function assertSafeBundleComponentPath(value: string): void {
  assert(value.length > 0, "Bundle component path must not be empty");
  assert(!value.includes("\\"), "Bundle component paths must use forward slashes");
  assert(!isAbsolute(value) && !win32.isAbsolute(value) && !posix.isAbsolute(value), "Bundle component path must be relative");
  assert(!value.includes(":"), "Bundle component path must not contain an ADS or drive separator");
  const segments = value.split("/");
  assert(segments.every(segment => segment.length > 0 && segment !== "." && segment !== ".."), "Bundle component path contains traversal");
  assert(segments.every(segment => !/[. ]$/u.test(segment)), "Bundle component path has an unsafe Windows suffix");
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
  assert(segments.every(segment => !reserved.test(segment)), "Bundle component path uses a Windows device name");
  assert(allowedComponentPaths.has(value), `Bundle component path is not allowlisted: ${value}`);
}

function parseComponent(value: unknown, label: string): ComponentDescriptor {
  assertPlainObject(value, label);
  assertString(value.path, `${label}.path`);
  assertSafeBundleComponentPath(value.path);
  assertHash(value.sha256, `${label}.sha256`);
  assertInteger(value.sizeBytes, `${label}.sizeBytes`);
  assertString(value.schemaKind, `${label}.schemaKind`);
  return {
    path: value.path,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
    schemaKind: value.schemaKind,
  };
}

export function parseSyntheticSplitBundleManifest(value: unknown): SyntheticSplitBundleManifest {
  assertPlainObject(value, "Bundle manifest");
  assert.equal(value.format, splitBundleFormat, "Unsupported bundle manifest format");
  assert.equal(value.formatVersion, splitBundleFormatVersion, "Unsupported bundle manifest version");
  assertString(value.bundleId, "bundleId");
  assertString(value.createdAt, "createdAt");
  assert(!Number.isNaN(Date.parse(value.createdAt)), "createdAt must be an ISO timestamp");
  assert.equal(value.testedScope, "synthetic-only-split-bundle", "Bundle scope is not synthetic-only");

  assertPlainObject(value.engine, "engine");
  assertString(value.engine.sqliteVersion, "engine.sqliteVersion");
  assert.equal(value.engine.splitConversionFormat, splitConversionFormat, "Bundle split-conversion format is unsupported");

  assertPlainObject(value.origin, "origin");
  assert.equal(value.origin.databaseSchemaVersion, 15, "Bundle origin schema is unsupported");
  assertHash(value.origin.databaseSha256, "origin.databaseSha256");
  assertHash(value.origin.conversionManifestSha256, "origin.conversionManifestSha256");

  assertPlainObject(value.controlState, "controlState");
  assert(Array.isArray(value.controlState.copiedCatalogHeads), "controlState.copiedCatalogHeads must be an array");
  const copiedCatalogHeads = value.controlState.copiedCatalogHeads.map((head, index) => {
    assertPlainObject(head, `copiedCatalogHeads[${index}]`);
    assertString(head.provider, `copiedCatalogHeads[${index}].provider`);
    assertString(head.feed, `copiedCatalogHeads[${index}].feed`);
    assert.equal(head.componentId, "legacy-baseline", "Copied catalog head has an unsupported component");
    assertString(head.sourceSnapshotId, `copiedCatalogHeads[${index}].sourceSnapshotId`);
    return {
      provider: head.provider,
      feed: head.feed,
      componentId: "legacy-baseline" as const,
      sourceSnapshotId: head.sourceSnapshotId,
    };
  });
  assert.deepEqual(copiedCatalogHeads, [...copiedCatalogHeads].sort((left, right) =>
    `${left.provider}\u0000${left.feed}`.localeCompare(`${right.provider}\u0000${right.feed}`)), "Copied catalog heads must be sorted");
  for (const epochName of ["referenceEpoch", "activationSequence"] as const) {
    const epoch: unknown = value.controlState[epochName];
    assertPlainObject(epoch, `controlState.${epochName}`);
    assert.equal(epoch.state, "unavailable", `${epochName} must remain explicitly unavailable in step 1`);
    assert.equal(epoch.reason, unavailableEpochReason, `${epochName} has an unexpected reason`);
  }

  const userBase = parseComponent(value.user, "user");
  assertPlainObject(value.user, "user");
  assert.equal(value.user.role, "mutable-user", "Bundle user role is invalid");
  assert.equal(userBase.path, splitBundleUserPath, "Bundle user path is not the v1 allowlisted path");
  assertSortedUniqueStrings(value.user.sourceSnapshotIds, "user.sourceSnapshotIds");
  assertCopiedUserHeads(value.user.copiedHeads);

  assert(Array.isArray(value.catalogComponents) && value.catalogComponents.length > 0, "Synthetic bundle must contain a catalog component");
  const paths = [userBase.path, ...value.catalogComponents.map((component, index) => {
    assertPlainObject(component, `catalogComponents[${index}]`);
    assertString(component.path, `catalogComponents[${index}].path`);
    return component.path;
  })];
  assert.equal(new Set(paths.map(path => path.toLocaleLowerCase("en-US"))).size, paths.length, "Bundle component paths collide by case");
  assert.equal(value.catalogComponents.length, 1, "Synthetic bundle must contain exactly one catalog component");
  const catalogRecord = value.catalogComponents[0];
  const catalogBase = parseComponent(catalogRecord, "catalogComponents[0]");
  assertPlainObject(catalogRecord, "catalogComponents[0]");
  assert.equal(catalogRecord.componentId, "legacy-baseline", "Catalog component ID is unsupported");
  assert.equal(catalogRecord.componentKind, "legacy-baseline", "Catalog component kind is unsupported");
  assert.equal(catalogBase.path, splitBundleCatalogPath, "Catalog component path is not the v1 allowlisted path");
  assertSortedUniqueStrings(catalogRecord.sourceSnapshotIds, "catalogComponents[0].sourceSnapshotIds");
  assertSortedUniqueStrings(catalogRecord.sourceSchemas, "catalogComponents[0].sourceSchemas");

  assertPlainObject(value.dependencyClosure, "dependencyClosure");
  assert.equal(value.dependencyClosure.complete, true, "Dependency closure must be complete");
  assert.deepEqual(value.dependencyClosure.componentIds, ["legacy-baseline"], "Dependency closure component set is invalid");
  assertSortedUniqueStrings(value.dependencyClosure.sourceSnapshotIds, "dependencyClosure.sourceSnapshotIds");
  assertSortedUniqueStrings(value.dependencyClosure.reasons, "dependencyClosure.reasons");
  assert.deepEqual(value.dependencyClosure.sourceSnapshotIds, value.user.sourceSnapshotIds, "User sources do not match dependency closure");
  assert.deepEqual(value.dependencyClosure.sourceSnapshotIds, catalogRecord.sourceSnapshotIds, "Catalog sources do not match dependency closure");

  assertSortedUniqueIntegers(value.profileSchemaVersions, "profileSchemaVersions");
  assertSortedUniqueIntegers(value.factSchemaVersions, "factSchemaVersions");
  assertPlainObject(value.validation, "validation");
  assert.deepEqual(value.validation, {
    integrity: "ok",
    foreignKeys: "ok",
    crossFileIdentity: "ok",
    publicationState: "complete",
  }, "Bundle validation state is incomplete");

  return value as unknown as SyntheticSplitBundleManifest;
}

async function assertAbsent(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Destination overwrite refused: ${path}`);
}

async function assertRegularUnlinkedFile(path: string, label: string): Promise<void> {
  const information = await lstat(path);
  assert(information.isFile() && !information.isSymbolicLink(), `${label} must be a regular non-reparse file`);
}

async function assertDirectoryUnlinked(path: string, label: string): Promise<void> {
  const information = await lstat(path);
  assert(information.isDirectory() && !information.isSymbolicLink(), `${label} must be a non-reparse directory`);
}

function isInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

async function resolveBundleFile(root: string, manifestPath: string): Promise<string> {
  assertSafeBundleComponentPath(manifestPath);
  await assertDirectoryUnlinked(root, "Bundle root");
  const rootReal = await realpath(root);
  let cursor = root;
  for (const segment of manifestPath.split("/")) {
    cursor = join(cursor, segment);
    const information = await lstat(cursor);
    assert(!information.isSymbolicLink(), `Bundle path contains a reparse point: ${manifestPath}`);
  }
  await assertRegularUnlinkedFile(cursor, `Bundle component ${manifestPath}`);
  const fileReal = await realpath(cursor);
  assert(isInside(resolve(rootReal), resolve(fileReal)), `Bundle component escapes its root: ${manifestPath}`);
  return cursor;
}

async function listBundleFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      assert(!entry.isSymbolicLink(), `Bundle contains a reparse point: ${relativePath}`);
      if (entry.isDirectory()) await visit(join(directory, entry.name), relativePath);
      else {
        assert(entry.isFile(), `Bundle contains an unsupported filesystem entry: ${relativePath}`);
        found.push(relativePath);
      }
    }
  };
  await visit(root, "");
  return found.sort();
}

async function assertSidecarFree(path: string): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      await lstat(`${path}${suffix}`);
      assert.fail(`SQLite component has a forbidden sidecar: ${path}${suffix}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function syncFile(path: string): Promise<void> {
  // Windows requires a writable handle for FlushFileBuffers/fsync.
  const handle = await open(path, process.platform === "win32" ? "r+" : "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function selectStrings(database: Database.Database, sql: string): string[] {
  return (database.prepare(sql).all() as Array<{ value: string }>).map(row => row.value);
}

function selectIntegers(database: Database.Database, sql: string): number[] {
  return (database.prepare(sql).all() as Array<{ value: number }>).map(row => row.value);
}

function assertCrossFileIdentityCoverage(catalog: Database.Database, user: Database.Database): void {
  const comparisons: Array<[string, string, string]> = [
    [
      `SELECT id AS source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
        provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots`,
      "SELECT * FROM catalog_sources",
      "source registry",
    ],
    ["SELECT oracle_id FROM oracle_cards", "SELECT oracle_id FROM catalog_oracle_identities", "Oracle registry"],
    [
      "SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings",
      "SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM catalog_printing_identities",
      "printing registry",
    ],
    ["SELECT printing_id,finish FROM printing_finishes", "SELECT printing_id,finish FROM catalog_finish_identities", "finish registry"],
    ["SELECT printing_id,face_index FROM printing_images", "SELECT printing_id,face_index FROM catalog_image_identities", "image registry"],
  ];
  for (const [catalogSql, userSql, label] of comparisons) {
    assert.deepEqual(canonicalRows(user.prepare(userSql).all()), canonicalRows(catalog.prepare(catalogSql).all()), `${label} does not match catalog component`);
  }

  const component = catalog.prepare("SELECT component_id,component_kind,origin_schema_version,origin_database_sha256 FROM catalog_components").all();
  assert.equal(component.length, 1, "Catalog component registry must contain one legacy baseline");
  assert.deepEqual(component[0], {
    component_id: "legacy-baseline",
    component_kind: "legacy-baseline",
    origin_schema_version: 15,
    origin_database_sha256: (user.prepare("SELECT value FROM experimental_conversion_metadata WHERE key='origin_database_sha256'").get() as { value: string }).value,
  });
  assert.deepEqual(
    canonicalRows(catalog.prepare("SELECT source_snapshot_id FROM catalog_component_sources WHERE component_id='legacy-baseline'").all()),
    canonicalRows(catalog.prepare("SELECT id AS source_snapshot_id FROM source_snapshots").all()),
    "Catalog component source membership is incomplete",
  );
}

function inspectSplitStores(catalogPath: string, userPath: string): SplitStoreInspection {
  const catalog = new Database(catalogPath, { readonly: true, fileMustExist: true });
  const user = new Database(userPath, { readonly: true, fileMustExist: true });
  try {
    assertDatabaseIntegrity(catalog);
    assertDatabaseIntegrity(user);
    assertCrossFileIdentityCoverage(catalog, user);
    const sourceSnapshotIds = selectStrings(catalog, "SELECT id AS value FROM source_snapshots ORDER BY id");
    const userSources = selectStrings(user, "SELECT source_snapshot_id AS value FROM catalog_sources ORDER BY source_snapshot_id");
    assert.deepEqual(userSources, sourceSnapshotIds, "User source closure differs from catalog source closure");
    const copiedCatalogHeads = (catalog.prepare(`SELECT provider,feed,'legacy-baseline' AS componentId,
      source_snapshot_id AS sourceSnapshotId FROM legacy_catalog_heads ORDER BY provider,feed`).all() as
      SplitStoreInspection["copiedCatalogHeads"]);
    const profileSchemaVersions = selectIntegers(user, "SELECT DISTINCT schema_version AS value FROM commander_rules_profiles ORDER BY schema_version");
    const factSchemaVersions = selectIntegers(catalog, `SELECT DISTINCT value FROM (
      SELECT schema_version AS value FROM commander_catalog_fact_snapshots
      UNION SELECT schema_version AS value FROM commander_catalog_facts) ORDER BY value`);
    const sourceSchemas = selectStrings(catalog, "SELECT DISTINCT source_schema AS value FROM source_snapshots ORDER BY source_schema");
    const dependencyReasons = ["identity-registry", "legacy-baseline"];
    if ((catalog.prepare("SELECT count(*) AS count FROM legacy_catalog_heads").get() as { count: number }).count > 0) dependencyReasons.push("active-head");
    if ((user.prepare("SELECT count(*) AS count FROM commander_rules_profiles").get() as { count: number }).count > 0) dependencyReasons.push("profile-binding");
    if ((catalog.prepare("SELECT count(*) AS count FROM price_observations").get() as { count: number }).count > 0) dependencyReasons.push("price-history");
    const originDatabaseSha256 = (catalog.prepare("SELECT origin_database_sha256 AS value FROM catalog_components WHERE component_id='legacy-baseline'").get() as { value: string }).value;
    const copiedUserHeads: CopiedUserHeads = {
      collectionSources: user.prepare("SELECT source_namespace AS sourceNamespace,active_snapshot_id AS snapshotId FROM collection_source_heads ORDER BY source_namespace").all() as CopiedUserHeads["collectionSources"],
      decks: user.prepare("SELECT deck_id AS deckId,active_version_id AS versionId FROM deck_heads ORDER BY deck_id").all() as CopiedUserHeads["decks"],
      commanderRulesProfiles: user.prepare("SELECT format,profile_id AS profileId FROM commander_rules_profile_heads ORDER BY format").all() as CopiedUserHeads["commanderRulesProfiles"],
    };
    assertHash(originDatabaseSha256, "catalog origin database hash");
    return {
      sqliteVersion: (catalog.prepare("SELECT sqlite_version() AS value").get() as { value: string }).value,
      sourceSnapshotIds,
      sourceSchemas,
      copiedCatalogHeads,
      profileSchemaVersions,
      factSchemaVersions,
      dependencyReasons: dependencyReasons.sort(),
      originDatabaseSha256,
      copiedUserHeads,
    };
  } finally {
    catalog.close();
    user.close();
  }
}

async function descriptor(path: string, relativePath: string, schemaKind: string): Promise<ComponentDescriptor> {
  const information = await stat(path);
  return {
    path: relativePath,
    sha256: await sha256File(path),
    sizeBytes: information.size,
    schemaKind,
  };
}

async function copyAndSync(
  source: string,
  destination: string,
  relativePath: string,
  destinationDirectory: string,
  hooks: SplitBundleTestHooks,
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  if (hooks.copyComponent) await hooks.copyComponent(source, destination, relativePath);
  else await copyFile(source, destination, constants.COPYFILE_EXCL);
  await syncFile(destination);
  await hooks.afterComponentCopy?.(relativePath, destinationDirectory);
}

function buildManifest(
  conversion: SplitConversionManifest,
  inspection: SplitStoreInspection,
  user: ComponentDescriptor,
  catalog: ComponentDescriptor,
  conversionManifestSha256: string,
  now: () => Date,
  bundleId: () => string,
): SyntheticSplitBundleManifest {
  assert.equal(conversion.source.schemaVersion, 15);
  assert.equal(conversion.source.sha256, inspection.originDatabaseSha256, "Conversion origin differs from split-store metadata");
  return {
    format: splitBundleFormat,
    formatVersion: splitBundleFormatVersion,
    bundleId: bundleId(),
    createdAt: now().toISOString(),
    testedScope: "synthetic-only-split-bundle",
    engine: { sqliteVersion: inspection.sqliteVersion, splitConversionFormat },
    origin: {
      databaseSchemaVersion: 15,
      databaseSha256: inspection.originDatabaseSha256,
      conversionManifestSha256,
    },
    controlState: {
      copiedCatalogHeads: inspection.copiedCatalogHeads,
      referenceEpoch: { state: "unavailable", reason: unavailableEpochReason },
      activationSequence: { state: "unavailable", reason: unavailableEpochReason },
    },
    user: {
      ...user,
      role: "mutable-user",
      sourceSnapshotIds: inspection.sourceSnapshotIds,
      copiedHeads: inspection.copiedUserHeads,
    },
    catalogComponents: [{
      ...catalog,
      componentId: "legacy-baseline",
      componentKind: "legacy-baseline",
      sourceSnapshotIds: inspection.sourceSnapshotIds,
      sourceSchemas: inspection.sourceSchemas,
    }],
    dependencyClosure: {
      complete: true,
      componentIds: ["legacy-baseline"],
      sourceSnapshotIds: inspection.sourceSnapshotIds,
      reasons: inspection.dependencyReasons,
    },
    profileSchemaVersions: inspection.profileSchemaVersions,
    factSchemaVersions: inspection.factSchemaVersions,
    validation: {
      integrity: "ok",
      foreignKeys: "ok",
      crossFileIdentity: "ok",
      publicationState: "complete",
    },
  };
}

async function publishManifest(path: string, manifest: SyntheticSplitBundleManifest): Promise<void> {
  parseSyntheticSplitBundleManifest(manifest);
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  await syncFile(path);
}

export async function createSyntheticSplitBundle(
  splitDirectory: string,
  destinationDirectory: string,
  options: {
    hooks?: SplitBundleTestHooks;
    now?: () => Date;
    bundleId?: () => string;
  } = {},
): Promise<SyntheticSplitBundleManifest> {
  const hooks = options.hooks ?? {};
  await assertAbsent(destinationDirectory);
  await assertDirectoryUnlinked(splitDirectory, "Split conversion directory");
  const conversion = await readSplitConversionManifest(splitDirectory);
  const conversionManifestPath = join(splitDirectory, splitConversionManifestName);
  await assertRegularUnlinkedFile(conversionManifestPath, "Split conversion manifest");
  const sourceFiles = (await readdir(splitDirectory)).sort();
  assert.deepEqual(sourceFiles, [splitCatalogFileName, splitConversionManifestName, splitUserFileName].sort(), "Split conversion directory contains undeclared files or SQLite sidecars");
  const sourceCatalogPath = join(splitDirectory, splitCatalogFileName);
  const sourceUserPath = join(splitDirectory, splitUserFileName);
  await assertSidecarFree(sourceCatalogPath);
  await assertSidecarFree(sourceUserPath);
  const inspection = inspectSplitStores(sourceCatalogPath, sourceUserPath);
  const sourceHashes = {
    catalog: await sha256File(sourceCatalogPath),
    user: await sha256File(sourceUserPath),
    conversion: await sha256File(conversionManifestPath),
  };

  await mkdir(join(destinationDirectory, "components"), { recursive: true });
  const destinationUserPath = join(destinationDirectory, ...splitBundleUserPath.split("/"));
  const destinationCatalogPath = join(destinationDirectory, ...splitBundleCatalogPath.split("/"));
  await copyAndSync(sourceUserPath, destinationUserPath, splitBundleUserPath, destinationDirectory, hooks);
  await copyAndSync(sourceCatalogPath, destinationCatalogPath, splitBundleCatalogPath, destinationDirectory, hooks);
  await assertSidecarFree(destinationUserPath);
  await assertSidecarFree(destinationCatalogPath);
  const copiedInspection = inspectSplitStores(destinationCatalogPath, destinationUserPath);
  assert.deepEqual(copiedInspection, inspection, "Copied bundle stores failed exact reconciliation");
  const userDescriptor = await descriptor(destinationUserPath, splitBundleUserPath, "experimental-split-user-v1");
  const catalogDescriptor = await descriptor(destinationCatalogPath, splitBundleCatalogPath, "legacy-catalog-baseline-v1");
  const manifest = buildManifest(
    conversion,
    inspection,
    userDescriptor,
    catalogDescriptor,
    sourceHashes.conversion,
    options.now ?? (() => new Date()),
    options.bundleId ?? randomUUID,
  );
  await hooks.beforeManifestWrite?.(destinationDirectory);
  assert.equal(await sha256File(sourceUserPath), sourceHashes.user, "Split user store changed while bundling");
  assert.equal(await sha256File(sourceCatalogPath), sourceHashes.catalog, "Split catalog store changed while bundling");
  assert.equal(await sha256File(conversionManifestPath), sourceHashes.conversion, "Split conversion manifest changed while bundling");
  await publishManifest(join(destinationDirectory, splitBundleManifestName), manifest);
  return manifest;
}

async function readBundleManifest(directory: string): Promise<{ manifest: SyntheticSplitBundleManifest; bytes: string }> {
  await assertDirectoryUnlinked(directory, "Bundle root");
  const path = join(directory, splitBundleManifestName);
  await assertRegularUnlinkedFile(path, "Bundle manifest");
  const bytes = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes);
  } catch (error) {
    throw new Error("Bundle manifest is not valid JSON", { cause: error });
  }
  return { manifest: parseSyntheticSplitBundleManifest(parsed), bytes };
}

export async function validateSyntheticSplitBundle(directory: string): Promise<SyntheticSplitBundleManifest> {
  const { manifest } = await readBundleManifest(directory);
  const declaredPaths = [
    splitBundleManifestName,
    manifest.user.path,
    ...manifest.catalogComponents.map(component => component.path),
  ].sort();
  assert.deepEqual(await listBundleFiles(directory), declaredPaths, "Bundle contains missing or undeclared components");
  const userPath = await resolveBundleFile(directory, manifest.user.path);
  const catalogPath = await resolveBundleFile(directory, manifest.catalogComponents[0]!.path);
  for (const [component, path, label] of [
    [manifest.user, userPath, "user"],
    [manifest.catalogComponents[0]!, catalogPath, "catalog"],
  ] as const) {
    const information = await stat(path);
    assert.equal(information.size, component.sizeBytes, `Bundle ${label} component size mismatch`);
    assert.equal(await sha256File(path), component.sha256, `Bundle ${label} component hash mismatch`);
    await assertSidecarFree(path);
  }
  const inspection = inspectSplitStores(catalogPath, userPath);
  assert.equal(inspection.sqliteVersion, manifest.engine.sqliteVersion, "Bundle SQLite engine metadata mismatch");
  assert.equal(inspection.originDatabaseSha256, manifest.origin.databaseSha256, "Bundle origin hash metadata mismatch");
  assert.deepEqual(inspection.copiedCatalogHeads, manifest.controlState.copiedCatalogHeads, "Bundle copied heads mismatch");
  assert.deepEqual(inspection.sourceSnapshotIds, manifest.dependencyClosure.sourceSnapshotIds, "Bundle source closure mismatch");
  assert.deepEqual(inspection.copiedUserHeads, manifest.user.copiedHeads, "Bundle copied user heads mismatch");
  assert.deepEqual(inspection.sourceSchemas, manifest.catalogComponents[0]!.sourceSchemas, "Bundle source schemas mismatch");
  assert.deepEqual(inspection.profileSchemaVersions, manifest.profileSchemaVersions, "Bundle profile schemas mismatch");
  assert.deepEqual(inspection.factSchemaVersions, manifest.factSchemaVersions, "Bundle fact schemas mismatch");
  assert.deepEqual(inspection.dependencyReasons, manifest.dependencyClosure.reasons, "Bundle dependency reasons mismatch");
  return manifest;
}

export async function restoreSyntheticSplitBundle(
  bundleDirectory: string,
  destinationDirectory: string,
  hooks: SplitBundleTestHooks = {},
): Promise<SyntheticSplitBundleManifest> {
  await assertAbsent(destinationDirectory);
  const { manifest, bytes: sourceManifestBytes } = await readBundleManifest(bundleDirectory);
  await validateSyntheticSplitBundle(bundleDirectory);
  await mkdir(join(destinationDirectory, "components"), { recursive: true });
  const entries: Array<[string, string]> = [
    [manifest.user.path, splitBundleUserPath],
    [manifest.catalogComponents[0]!.path, splitBundleCatalogPath],
  ];
  for (const [sourceRelativePath, destinationRelativePath] of entries) {
    const source = await resolveBundleFile(bundleDirectory, sourceRelativePath);
    const destination = join(destinationDirectory, ...destinationRelativePath.split("/"));
    await copyAndSync(source, destination, destinationRelativePath, destinationDirectory, hooks);
  }
  const restoredUser = join(destinationDirectory, ...splitBundleUserPath.split("/"));
  const restoredCatalog = join(destinationDirectory, ...splitBundleCatalogPath.split("/"));
  inspectSplitStores(restoredCatalog, restoredUser);
  assert.equal(await sha256File(restoredUser), manifest.user.sha256, "Restored user component hash mismatch");
  assert.equal(await sha256File(restoredCatalog), manifest.catalogComponents[0]!.sha256, "Restored catalog component hash mismatch");
  await hooks.beforeManifestWrite?.(destinationDirectory);
  const currentSourceManifest = await readFile(join(bundleDirectory, splitBundleManifestName), "utf8");
  assert.equal(currentSourceManifest, sourceManifestBytes, "Source bundle manifest changed during restore");
  await writeFile(join(destinationDirectory, splitBundleManifestName), sourceManifestBytes, { encoding: "utf8", flag: "wx" });
  await syncFile(join(destinationDirectory, splitBundleManifestName));
  return validateSyntheticSplitBundle(destinationDirectory);
}
