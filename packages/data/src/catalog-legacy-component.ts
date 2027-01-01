import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertDatabaseIntegrity } from "./backup.js";
import { assertCommanderCatalogFactSnapshot } from "./commander-catalog-store.js";
import { catalogSchemaSha256 } from "./catalog-reference-control.js";
import { catalogEvidenceSha256 } from "./catalog-evidence-hash.js";
import type { DatabaseConnection } from "./database.js";
import {
  assertVerifiedCatalogLease,
  GuardedCatalogFileCache,
  type GuardedCatalogFileCacheOptions,
  type CatalogVerificationIdentity,
  type VerifiedCatalogFileLease,
} from "./catalog-verified-files.js";

export const legacyCatalogTables = [
  "source_snapshots",
  "oracle_cards",
  "card_faces",
  "oracle_name_aliases",
  "printings",
  "printing_name_aliases",
  "printing_finishes",
  "printing_images",
  "printing_face_facts",
  "card_relations",
  "price_observations",
  "commander_catalog_fact_snapshots",
  "commander_catalog_facts",
] as const;
export interface CatalogRowDigest {
  table: string;
  rows: number;
  sha256: string;
}
export interface LegacyCatalogReceipt {
  identity: CatalogVerificationIdentity;
  schemaSha256: string;
  originDatabaseSha256: string;
  sourceSnapshotIds: string[];
  rows: CatalogRowDigest[];
  sequencesSha256: string;
}
/** Component locations are deployment details, not immutable catalog identities. */
export function legacyCatalogRegistrationReceipt(receipt: LegacyCatalogReceipt): LegacyCatalogReceipt {
  return { ...structuredClone(receipt), identity: { ...receipt.identity, path: "components/legacy-catalog.sqlite" } };
}
const verifiedReceipts = new WeakMap<object, LegacyCatalogReceipt>();
export function assertLegacyCatalogLease(lease: VerifiedCatalogFileLease<object>, receipt: LegacyCatalogReceipt): void {
  assertVerifiedCatalogLease(lease);
  assert.deepEqual(verifiedReceipts.get(lease.evidence), receipt, "Legacy catalog proof does not cover this receipt");
  assert.deepEqual(lease.identity, receipt.identity, "Legacy catalog lease identity changed");
}
const originalRowEncoding = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? { sqliteInteger: String(item) } : item));
function catalogRowEncoding(value: unknown): string {
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    return originalRowEncoding(value);
  }
  const row = value as Record<string, unknown>;
  if (typeof row.toJSON === "function") return originalRowEncoding(value);
  // The digest loop exclusively owns each fresh SQLite row. Normalize integers
  // once so JSON's native serializer retains the exact existing evidence bytes.
  for (const key of Object.keys(row)) {
    const item = row[key];
    if (typeof item === "bigint") row[key] = { sqliteInteger: String(item) };
    else if (item !== null && typeof item === "object" && !Buffer.isBuffer(item)) return originalRowEncoding(row);
  }
  return JSON.stringify(row);
}
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
function catalogQueryDigest(db: import("better-sqlite3").Database, sql: string) {
  const digest = createHash("sha256");
  let rows = 0;
  for (const row of db.prepare(sql).safeIntegers().iterate()) {
    digest.update(catalogRowEncoding(row)).update("\n");
    rows++;
    assert(Number.isSafeInteger(rows), "Catalog row count exceeds supported range");
  }
  return { rows, sha256: digest.digest("hex") };
}
export function catalogTableDigest(
  db: import("better-sqlite3").Database,
  table: string,
  columns?: readonly string[],
): CatalogRowDigest {
  const layout = db
    .prepare("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?")
    .safeIntegers(false)
    .get(table) as { wr: number } | undefined;
  let order = "rowid";
  if (layout?.wr) {
    const columns = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk").all(table) as {
      name: string;
    }[];
    assert(columns.length > 0, "WITHOUT ROWID table requires an explicit primary key");
    order = columns.map(({ name }) => quote(name)).join(",");
  }
  const source = quote(table);
  const projection = columns ? columns.map((name) => `${source}.${quote(name)}`).join(",") : "*";
  return { table, ...catalogQueryDigest(db, `SELECT ${projection} FROM ${source} ORDER BY ${order}`) };
}
export function catalogSequencesSha256(db: import("better-sqlite3").Database): string {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get()
    ? catalogQueryDigest(db, "SELECT name,seq FROM sqlite_sequence ORDER BY name").sha256
    : createHash("sha256").digest("hex");
}

export type LegacyCatalogCacheOptions = Pick<
  GuardedCatalogFileCacheOptions,
  "stamps" | "openGuard" | "onDeepFailure" | "onDeepComplete" | "deferBackground" | "onStampResult"
>;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Only a receipt reconciled against a verified conversion may authorize this verifier. */
export function createLegacyCatalogCache(input: LegacyCatalogReceipt, options: LegacyCatalogCacheOptions = {}) {
  // Hash and verify one frozen snapshot so caller mutations can never separate the stamp from the proof.
  const receipt = deepFreeze(structuredClone(input));
  assert.equal(
    receipt.identity.format,
    "mtg-tool-catalog-conversion-v1",
    "Synthetic manifests cannot authorize a production legacy component",
  );
  assert.equal(receipt.identity.schemaVersion, 1, "Unsupported legacy component schema");
  assert.equal(
    receipt.identity.normalizationVersion,
    "preserved-schema-15",
    "Unsupported legacy normalization identity",
  );
  assert.deepEqual(
    receipt.rows.map((row) => row.table),
    legacyCatalogTables,
    "Incomplete legacy row reconciliation",
  );
  return new GuardedCatalogFileCache(
    async (identity, open, deep) => {
      assert.deepEqual(identity, receipt.identity, "Legacy component receipt changed");
      const connection = open(),
        db = connection.sqlite;
      try {
        assert.equal(
          receipt.identity.runtimeVersion,
          `${process.versions.node}/${String(db.prepare("SELECT sqlite_version()").pluck().get())}`,
          "Legacy component runtime compatibility changed",
        );
        assert.equal(catalogSchemaSha256(db), receipt.schemaSha256, "Legacy catalog schema changed");
        const actual = (
          db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {
            name: string;
          }[]
        )
          .map((row) => row.name)
          .sort();
        assert.deepEqual(
          actual,
          [
            ...legacyCatalogTables,
            "catalog_components",
            "catalog_component_sources",
            "legacy_catalog_heads",
            "conversion_copy_progress",
            "conversion_schema",
          ].sort(),
          "Unclassified legacy component table",
        );
        if (deep) assertLegacyCatalogDeepChecks(connection, receipt);
        const ids = (db.prepare("SELECT id FROM source_snapshots ORDER BY id").all() as { id: string }[]).map(
          (row) => row.id,
        );
        assert.deepEqual(ids, receipt.sourceSnapshotIds, "Legacy source closure changed");
        assert.deepEqual(db.prepare("SELECT * FROM catalog_components").all(), [
          {
            component_id: "legacy-baseline",
            component_kind: "legacy-baseline",
            origin_schema_version: 15,
            origin_database_sha256: receipt.originDatabaseSha256,
          },
        ]);
        assert.deepEqual(
          db.prepare("SELECT * FROM catalog_component_sources ORDER BY source_snapshot_id").all(),
          db
            .prepare(
              "SELECT 'legacy-baseline' component_id,id source_snapshot_id,status original_status FROM source_snapshots ORDER BY id",
            )
            .all(),
        );
        assert.deepEqual(db.prepare("SELECT * FROM conversion_schema").all(), [{ singleton: 1, version: 1 }]);
        const heads = db
          .prepare("SELECT provider,feed,source_snapshot_id FROM legacy_catalog_heads ORDER BY provider,feed")
          .all() as { provider: string; feed: string; source_snapshot_id: string }[];
        assert.deepEqual(
          heads,
          db
            .prepare(
              "SELECT provider,feed,id source_snapshot_id FROM source_snapshots WHERE status='active' ORDER BY provider,feed",
            )
            .all(),
        );
        const evidence = Object.freeze({
          generationId: "legacy-baseline",
          sourceSnapshotIds: Object.freeze(ids),
          heads: Object.freeze(heads.map((row) => Object.freeze(row))),
          retainedHistory: "all-legacy" as const,
        });
        verifiedReceipts.set(evidence, receipt);
        return evidence;
      } finally {
        connection.close();
      }
    },
    {
      // Stamps are opt-in: backup copy and verify paths must always deep-check what they copy.
      stamps: options.stamps,
      proofContext: catalogEvidenceSha256({
        ...receipt,
        identity: { ...receipt.identity, path: receipt.identity.path.toLowerCase() },
      }),
      openGuard: options.openGuard,
      deferBackground: options.deferBackground,
      deepJob: { job: "legacy-catalog", data: { receipt } },
      onDeepFailure: options.onDeepFailure,
      onDeepComplete: options.onDeepComplete,
      onStampResult: options.onStampResult,
    },
  );
}

/**
 * The expensive half of the legacy proof: whole-database integrity, per-row reconciliation and the Commander
 * fact manifests. It is a pure function of the file bytes and the receipt, so it runs on the first full verify
 * and again in a background worker whenever a verified stamp let startup skip it.
 */
export function assertLegacyCatalogDeepChecks(
  connection: DatabaseConnection,
  receipt: LegacyCatalogReceipt,
  onProgress?: (recordsChecked: number) => void,
): void {
  const db = connection.sqlite;
  assertDatabaseIntegrity(db);
  let checked = 0;
  for (const row of receipt.rows) {
    const digest = catalogTableDigest(db, row.table);
    assert.deepEqual(digest, row, "Legacy row/history reconciliation failed");
    checked += digest.rows;
    onProgress?.(checked);
  }
  assert.equal(catalogSequencesSha256(db), receipt.sequencesSha256, "Legacy catalog sequences changed");
  const manifests = db
    .prepare("SELECT source_snapshot_id,fact_count FROM commander_catalog_fact_snapshots ORDER BY source_snapshot_id")
    .all() as { source_snapshot_id: string; fact_count: number }[];
  // A preserved legacy source without a fact manifest remains explicitly unavailable.
  for (const manifest of manifests)
    assertCommanderCatalogFactSnapshot(connection, manifest.source_snapshot_id, manifest.fact_count);
  assert.equal(
    db
      .prepare(`SELECT count(*) FROM commander_catalog_facts f LEFT JOIN commander_catalog_fact_snapshots s
        ON s.source_snapshot_id=f.source_snapshot_id WHERE s.source_snapshot_id IS NULL`)
      .pluck()
      .get(),
    0,
    "Unmanifested legacy Commander facts",
  );
}
