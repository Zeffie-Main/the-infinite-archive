import assert from "node:assert/strict";
import { join } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { sourceSnapshotRefSchema } from "@mtg-tool/shared";
import { catalogEvidenceSha256 } from "./catalog-evidence-hash.js";
import { legacyCatalogTables } from "./catalog-legacy-component.js";
import {
  SCRYFALL_ALL_CARDS_FEED,
  SCRYFALL_CATALOG_PROVIDER,
  SCRYFALL_CATALOG_SOURCE_SCHEMA,
  knownNormalizationVersion,
} from "./catalog-source.js";
import {
  assertVerifiedCatalogLease,
  GuardedCatalogFileCache,
  type CatalogVerificationIdentity,
  type GuardedCatalogFileCacheOptions,
  type VerifiedCatalogFileLease,
} from "./catalog-verified-files.js";
import {
  assertProductionCandidateSchema,
  inspectProductionCandidate,
  productionCandidateFileVersion,
  productionCandidateFormat,
  productionCandidateNormalization,
  type ProductionCandidateSchemaVersion,
} from "./catalog-production-candidate-schema.js";
const fileName = "catalog.sqlite",
  hash = catalogEvidenceSha256;
type Inspection = ReturnType<typeof inspectProductionCandidate>;
export interface ProductionCandidateManifest {
  format: typeof productionCandidateFormat;
  schemaVersion: ProductionCandidateSchemaVersion;
  normalizationVersion: typeof productionCandidateNormalization;
  generationId: string;
  fingerprint: string;
  source: ReturnType<typeof sourceSnapshotRefSchema.parse>;
  runtimeVersion: string;
  sha256: string;
  sizeBytes: number;
  inspection: Inspection;
}
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const productionCandidateManifestSchema = z.strictObject({
  format: z.literal(productionCandidateFormat),
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  normalizationVersion: z.literal(productionCandidateNormalization),
  generationId: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/u)
    .refine((id) => id !== "legacy-baseline"),
  fingerprint: sha256,
  source: sourceSnapshotRefSchema,
  runtimeVersion: z.string().min(1),
  sha256,
  sizeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  inspection: z.strictObject({
    schemaSha256: sha256,
    rows: z.array(
      z.strictObject({
        table: z.enum(legacyCatalogTables),
        rows: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        sha256,
      }),
    ),
    sequencesSha256: sha256,
    records: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    oracleCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    sourceSnapshotId: z.uuid(),
  }),
});
const verifiedCandidates = new WeakMap<object, ProductionCandidateManifest>();
export function assertProductionCandidateLease(
  lease: VerifiedCatalogFileLease<object>,
  manifest: ProductionCandidateManifest,
): void {
  assertVerifiedCatalogLease(lease);
  assert.deepEqual(verifiedCandidates.get(lease.evidence), manifest, "Candidate proof does not cover this manifest");
  assert.deepEqual(
    lease.identity,
    { ...productionCandidateIdentity("", manifest), path: lease.identity.path },
    "Candidate lease identity changed",
  );
}

export function productionCandidateRuntimeVersion(): string {
  const db = new Database(":memory:");
  try {
    return `${process.versions.node}/${String(db.prepare("SELECT sqlite_version()").pluck().get())}`;
  } finally {
    db.close();
  }
}
export function productionCandidateIdentity(
  directory: string,
  manifest: ProductionCandidateManifest,
): CatalogVerificationIdentity {
  return {
    path: join(directory, fileName),
    format: manifest.format,
    schemaVersion: manifest.schemaVersion,
    normalizationVersion: manifest.normalizationVersion,
    runtimeVersion: manifest.runtimeVersion,
    sourceManifestSha256: hash(manifest.source),
    sha256: manifest.sha256,
    sizeBytes: manifest.sizeBytes,
  };
}

/** The full proof is independently derived under native protection; synthetic receipts never authorize this cache. */
export function createProductionCandidateCache(
  manifestInput: ProductionCandidateManifest,
  options: Pick<
    GuardedCatalogFileCacheOptions,
    "stamps" | "onDeepFailure" | "onDeepComplete" | "deferBackground" | "onStampResult"
  > & {
    /**
     * Set only by the builder that inspected these exact bytes under its own native guard (still held) and matched the
     * result to this manifest; the seal acquire then skips repeating the full inspection. Never for published files.
     */
    inspectedUnderBuilderGuard?: true;
  } = {},
) {
  const { inspectedUnderBuilderGuard, ...cacheOptions } = options;
  const manifest = productionCandidateManifestSchema.parse(structuredClone(manifestInput));
  assert.deepEqual(
    manifest.inspection.rows.map((row) => row.table),
    legacyCatalogTables,
    "Incomplete candidate row proof",
  );
  assert.equal(manifest.inspection.sourceSnapshotId, manifest.source.snapshotId, "Candidate inspection source changed");
  assert.equal(manifest.format, productionCandidateFormat, "Unsupported production candidate format");
  assert([1, 2, 3].includes(manifest.schemaVersion), "Unsupported production candidate schema");
  assert.equal(
    manifest.normalizationVersion,
    productionCandidateNormalization,
    "Unsupported production candidate normalization",
  );
  assert(
    /^[a-z][a-z0-9-]{0,63}$/u.test(manifest.generationId) && manifest.generationId !== "legacy-baseline",
    "Invalid candidate ID",
  );
  assert(/^[a-f0-9]{64}$/u.test(manifest.fingerprint), "Invalid candidate implementation pin");
  assert.deepEqual(sourceSnapshotRefSchema.parse(manifest.source), manifest.source, "Malformed candidate source");
  assert.equal(manifest.source.provider, SCRYFALL_CATALOG_PROVIDER);
  assert.equal(manifest.source.feed, SCRYFALL_ALL_CARDS_FEED);
  assert(
    knownNormalizationVersion(
      manifest.source.sourceSchema,
      "scryfall-card-object-v",
      SCRYFALL_CATALOG_SOURCE_SCHEMA,
      9,
    ),
    "Unsupported candidate source schema",
  );
  assert.equal(manifest.runtimeVersion, productionCandidateRuntimeVersion(), "Production candidate runtime changed");
  // The build fingerprint governs resumable construction, not verification of published data.
  const { fingerprint: _buildFingerprint, ...dataProof } = manifest;
  return new GuardedCatalogFileCache(
    async (input, openImmutable, deep) => {
      assert.deepEqual(
        input,
        { ...productionCandidateIdentity("", manifest), path: input.path },
        "Candidate byte/compatibility identity changed",
      );
      const connection = openImmutable();
      try {
        assert.equal(
          productionCandidateFileVersion(connection),
          manifest.schemaVersion,
          "Candidate schema version differs from its manifest",
        );
        if (deep && !inspectedUnderBuilderGuard) {
          assert.deepEqual(
            inspectProductionCandidate(connection, manifest.inspection.records, manifest.source.snapshotId, false),
            manifest.inspection,
            "Production candidate full proof changed",
          );
        } else {
          assert.equal(assertProductionCandidateSchema(connection, false), manifest.inspection.schemaSha256);
        }
        assert.deepEqual(
          connection.sqlite
            .prepare(`SELECT id,provider,feed,provider_updated_at,provider_updated_state,
        provider_updated_reason,retrieved_at,content_sha256,source_schema,status FROM source_snapshots`)
            .all(),
          [productionCandidateSourceRow(manifest.source)],
          "Candidate source manifest differs from its catalog",
        );
        const evidence = Object.freeze({
          generationId: manifest.generationId,
          source: Object.freeze(structuredClone(manifest.source)),
          inspectionSha256: hash(manifest.inspection),
        });
        verifiedCandidates.set(evidence, manifest);
        return evidence;
      } finally {
        connection.close();
      }
    },
    { ...cacheOptions, proofContext: hash(dataProof), deepJob: { job: "candidate-catalog", data: { manifest } } },
  );
}
export function productionCandidateSourceRow(source: ProductionCandidateManifest["source"]) {
  assert.equal(source.providerUpdatedAt.state, "known", "Candidate requires its discovered source timestamp");
  return {
    id: source.snapshotId,
    provider: source.provider,
    feed: source.feed,
    provider_updated_at: source.providerUpdatedAt.state === "known" ? source.providerUpdatedAt.value : null,
    provider_updated_state: "known",
    provider_updated_reason: null,
    retrieved_at: source.retrievedAt,
    content_sha256: source.contentSha256,
    source_schema: source.sourceSchema,
    status: "staging",
  };
}
