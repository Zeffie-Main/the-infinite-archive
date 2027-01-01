import assert from "node:assert/strict";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { captureCatalogReferenceSnapshot } from "./catalog-reference-snapshot.js";
import { createCatalogDependencyResolver } from "./catalog-dependency-resolver.js";
import {
  createLegacyCatalogCache,
  legacyCatalogRegistrationReceipt,
  type LegacyCatalogReceipt,
} from "./catalog-legacy-component.js";
import {
  productionActivationExtension,
  productionInventoryMetadata,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import { type CatalogReadLease, type CatalogReadStore } from "./catalog-read-store.js";
import { createGuardedCatalogReadView } from "./catalog-read-view.js";
import {
  validateCatalogReferenceControl,
  type CatalogReferenceControlIdentity,
  type CatalogStartupValidation,
} from "./catalog-reference-control.js";
import { openImmutableCatalog } from "./catalog-verified-files.js";

export interface ProductionLegacyReadStoreOptions {
  userPath: string;
  /** Derived by the reconciled initializer, never trusted from an unverified self-reported hash. */
  controls: CatalogReferenceControlIdentity;
  legacy: LegacyCatalogReceipt;
  /** Failed startup cleanup disables stamp reuse for this reader. */
  allowVerificationStamp?: boolean;
  /** Single-start proof from this process; absent outside startup admission. */
  startupValidation?: CatalogStartupValidation;
  onInventoryValidation?: () => void;
  /** Local diagnostic observer only; observer failures never change verification. */
  onPerformanceStage?: (stage: string, milliseconds: number) => void;
}
export interface ProductionLegacyReadStore extends CatalogReadStore {
  close(): void;
}

/** Production-format legacy reader. Candidate/multi-component and application selection remain separate gates. */
export async function openProductionLegacyReadStore(
  input: ProductionLegacyReadStoreOptions,
): Promise<ProductionLegacyReadStore> {
  const userPath = resolve(input.userPath),
    controls = structuredClone(input.controls),
    receipt = structuredClone(input.legacy);
  assert.equal(input.userPath, userPath, "Production user path must be canonical and absolute");
  const cache = createLegacyCatalogCache(receipt);
  // Keep a user handle alive throughout the process owner lifetime, including between requests.
  const owner = new Database(userPath, { fileMustExist: true });
  let closed = false;
  let lastValidated: string | undefined;
  try {
    validateCatalogReferenceControl(owner, controls, productionActivationExtension, input.startupValidation);
    const schemaVersion = owner.pragma("schema_version", { simple: true });
    const initial = await cache.acquire(receipt.identity);
    initial.release();
    return {
      async acquire(): Promise<CatalogReadLease> {
        assert(!closed, "Production catalog read store is closed");
        const sqlite = new Database(userPath, { readonly: true, fileMustExist: true });
        let proof: Awaited<ReturnType<typeof cache.acquire>> | undefined;
        try {
          sqlite.function("catalog_gate_authorized", () => 0);
          sqlite.function("catalog_activation_authorized", () => 0);
          sqlite.pragma("foreign_keys=ON");
          sqlite.pragma("query_only=ON");
          sqlite.exec("BEGIN");
          // First SELECT fixes the WAL snapshot before the asynchronous lease acquisition.
          const snapshot = readProductionActivationSnapshot(sqlite);
          assert.equal(snapshot.reference.storeId, controls.storeId, "Production user store identity changed");
          assert.equal(
            sqlite.pragma("schema_version", { simple: true }),
            schemaVersion,
            "Production user schema changed since startup",
          );
          assert.equal(snapshot.head.state, "healthy", "Catalog head unavailable: smoke/recovery required");
          assert.equal(
            snapshot.reference.gateState,
            "healthy",
            "Catalog writer gate unavailable: smoke/recovery required",
          );
          const set = sqlite
            .prepare("SELECT generation_id,source_snapshot_id FROM catalog_dependency_sets WHERE set_id=?")
            .get(snapshot.head.activeSetId!) as { generation_id: string; source_snapshot_id: string } | undefined;
          assert(set && set.generation_id === "legacy-baseline", "Unsupported production reader component format");
          assert.deepEqual(
            sqlite
              .prepare("SELECT receipt_json FROM catalog_store_components WHERE generation_id=?")
              .get(set.generation_id),
            { receipt_json: JSON.stringify(legacyCatalogRegistrationReceipt(receipt)) },
            "Production registered component changed",
          );
          proof = await cache.acquire(receipt.identity);
          assert(!closed, "Production catalog store closed during acquisition");
          // Direct trusted SQL also advances the epoch. Reconcile each changed snapshot once;
          // an unknown new key fails closed, and failed validation never populates this cache.
          const validationKey = JSON.stringify([
            snapshot.reference.referenceEpoch,
            snapshot.head.activeSetId,
            snapshot.head.sequence,
            snapshot.reference.gateRevision,
          ]);
          if (lastValidated !== validationKey) {
            const inventory = captureCatalogReferenceSnapshot(sqlite, productionInventoryMetadata);
            try {
              const catalog = openImmutableCatalog(proof);
              try {
                inventory.map(createCatalogDependencyResolver(catalog.sqlite, set.generation_id), false);
                assert(
                  catalog.sqlite
                    .prepare("SELECT 1 FROM legacy_catalog_heads WHERE source_snapshot_id=?")
                    .get(set.source_snapshot_id),
                  "Production active source changed",
                );
                assert.deepEqual(
                  sqlite
                    .prepare(`SELECT source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
                provider_updated_reason,retrieved_at,content_sha256,source_schema FROM catalog_sources ORDER BY source_snapshot_id`)
                    .all(),
                  catalog.sqlite
                    .prepare(`SELECT id source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
                provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots ORDER BY id`)
                    .all(),
                  "User catalog source provenance differs from verified catalog",
                );
              } finally {
                catalog.close();
              }
            } finally {
              inventory.close();
            }
            input.onInventoryValidation?.();
            lastValidated = validationKey;
          }
          const art = sqlite
            .prepare(`SELECT DISTINCT artwork_printing_id printingId,artwork_face_index faceIndex
            FROM deck_presentations WHERE artwork_printing_id IS NOT NULL`)
            .all() as { printingId: string; faceIndex: number }[];
          const connection = createGuardedCatalogReadView(
            sqlite,
            [
              {
                generationId: set.generation_id,
                path: receipt.identity.path,
                sourceSnapshotIds: proof.evidence.sourceSnapshotIds,
                lease: proof,
              },
            ],
            set.source_snapshot_id,
            art.map((row) => ({ ...row, generationId: set.generation_id })),
          );
          const retained = proof;
          let released = false;
          return {
            connection,
            storeId: controls.storeId,
            generationId: set.generation_id,
            dependencySetId: snapshot.head.activeSetId!,
            activationSequence: snapshot.head.sequence,
            referenceEpoch: snapshot.reference.referenceEpoch,
            gateRevision: snapshot.reference.gateRevision,
            sourceSnapshotId: set.source_snapshot_id,
            retainedGenerationIds: Object.freeze([set.generation_id]),
            release() {
              if (released) return;
              released = true;
              try {
                connection.close();
              } finally {
                retained.release();
              }
            },
          };
        } catch (error) {
          try {
            if (sqlite.open) sqlite.close();
          } finally {
            proof?.release();
          }
          throw error;
        }
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          owner.close();
        } finally {
          cache.close();
        }
      },
    };
  } catch (error) {
    owner.close();
    cache.close();
    throw error;
  }
}
