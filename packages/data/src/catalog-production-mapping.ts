import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import type Database from "better-sqlite3";
import type { Family, Requirement } from "./catalog-dependency-inventory.js";
import type { CatalogDependencyProof } from "./catalog-dependency-resolver.js";
import { assertLegacyCatalogLease, type LegacyCatalogReceipt } from "./catalog-legacy-component.js";
import { assertProductionCandidateLease, type ProductionCandidateManifest } from "./catalog-production-candidate.js";
import {
  assertVerifiedCatalogLease,
  immutableCatalogUri,
  openImmutableCatalog,
  type VerifiedCatalogFileLease,
} from "./catalog-verified-files.js";

export type ProductionMappingComponent =
  | {
      kind: "legacy";
      generationId: "legacy-baseline";
      receipt: LegacyCatalogReceipt;
      lease: VerifiedCatalogFileLease<object>;
    }
  | {
      kind: "candidate";
      generationId: string;
      manifest: ProductionCandidateManifest;
      lease: VerifiedCatalogFileLease<object>;
    };
export interface ProductionReferencePin {
  family: "image" | "source";
  key: (string | number)[];
  generationId: string;
}
export interface ProductionMappedProof extends CatalogDependencyProof {
  reason: "original-art" | "original-source" | "current" | "historical";
}
const keyOf = (family: Family, key: readonly (string | number)[]) => JSON.stringify([family, key]);
export const productionSourceColumns = [
  "provider",
  "feed",
  "provider_updated_at",
  "provider_updated_state",
  "provider_updated_reason",
  "retrieved_at",
  "content_sha256",
  "source_schema",
] as const;
export const productionMappingQuery = (alias: string, family: Family) =>
  ({
    oracle: `SELECT source_snapshot_id FROM ${alias}.oracle_cards WHERE oracle_id=?`,
    printing: `SELECT source_snapshot_id FROM ${alias}.printings WHERE printing_id=?`,
    "printing-oracle": `SELECT source_snapshot_id FROM ${alias}.printings WHERE printing_id=? AND oracle_id=? AND oracle_id_state='known'`,
    finish: `SELECT p.source_snapshot_id FROM ${alias}.printing_finishes f JOIN ${alias}.printings p ON p.printing_id=f.printing_id WHERE f.printing_id=? AND f.finish=?`,
    image: `SELECT source_snapshot_id FROM ${alias}.printing_images WHERE printing_id=? AND face_index=?`,
    source: `SELECT id source_snapshot_id FROM ${alias}.source_snapshots WHERE id=?`,
  })[family];

// Pairwise indexed SQL checks every identity, including keys absent from the user inventory.
const certifiedPairs = new Map<string, true>();
const maximumCertifiedPairs = 256;
export interface ProductionComponentPairIdentity {
  generationId: string;
  sha256: string;
}
const pairKey = (
  left: Pick<ProductionComponentPairIdentity, "sha256">,
  right: Pick<ProductionComponentPairIdentity, "sha256">,
) => [left.sha256, right.sha256].sort().join(":");

/**
 * Pairwise conflict checks are a pure function of the two verified files, so a
 * passing pair is retained for the process. A conflicting check throws before
 * the pair is cached; a changed file has a different hash and checks again.
 * Exported for the focused cache regression test.
 */
export function certifyProductionComponentPair(
  left: ProductionComponentPairIdentity,
  right: ProductionComponentPairIdentity,
  check: () => void,
): boolean {
  const key = pairKey(left, right);
  if (certifiedPairs.has(key)) return true;
  check();
  retainCertifiedPair(key);
  return false;
}

function retainCertifiedPair(key: string) {
  certifiedPairs.set(key, true);
  if (certifiedPairs.size > maximumCertifiedPairs) certifiedPairs.delete(certifiedPairs.keys().next().value!);
}

const pairQueries = (a: string, b: string) => [
  {
    sql: `SELECT a.printing_id FROM ${a}.printings a JOIN ${b}.printings b USING(printing_id)
      WHERE a.oracle_id IS NOT NULL AND b.oracle_id IS NOT NULL AND a.oracle_id IS NOT b.oracle_id LIMIT 1`,
    error: "Conflicting production printing/Oracle identity",
  },
  {
    sql: `SELECT a.id FROM ${a}.source_snapshots a JOIN ${b}.source_snapshots b USING(id)
      WHERE ${productionSourceColumns.map((column) => `a.${column} IS NOT b.${column}`).join(" OR ")} LIMIT 1`,
    error: "Conflicting production source provenance",
  },
];

type Pair = [VerifiedCatalogFileLease<object>, VerifiedCatalogFileLease<object>];

/** The caller keeps every lease open until all workers have closed their read-only connections. */
export async function verifyProductionComponentPairs(leases: readonly VerifiedCatalogFileLease<object>[]) {
  const pairs: Pair[] = [];
  for (let i = 0; i < leases.length; i++) {
    for (let j = i + 1; j < leases.length; j++) {
      const left = leases[i]!;
      const right = leases[j]!;
      if (!certifiedPairs.has(pairKey(left.identity, right.identity))) pairs.push([left, right]);
    }
  }
  // The resolver handles small or already certified closures on its existing connection.
  if (pairs.length < 6) return;
  for (const lease of leases) {
    assertVerifiedCatalogLease(lease);
    const probe = openImmutableCatalog(lease);
    probe.close();
  }
  const workers = Array.from({ length: Math.min(12, availableParallelism(), pairs.length) }, () => [] as string[][]);
  pairs.forEach((pair, index) => {
    workers[index % workers.length]!.push(pair.map((lease) => immutableCatalogUri(lease.identity.path)));
  });
  const driver = createRequire(import.meta.url).resolve("better-sqlite3");
  // Keep the guards held even if one worker fails before its peers finish.
  const results = await Promise.allSettled(
    workers.map(
      (paths) =>
        new Promise<void>((done, reject) => {
          const worker = new Worker(
            `const { workerData } = require("node:worker_threads");
        const Database = require(workerData.driver);
        for (const [left, right] of workerData.paths) {
          const db = new Database(left, { readonly: true, fileMustExist: true });
          try {
            db.prepare("ATTACH DATABASE ? AS other").run(right);
            db.pragma("query_only=ON");
            db.pragma("main.mmap_size=268435456");
            db.pragma("other.mmap_size=268435456");
            for (const { sql, error } of workerData.queries) {
              if (db.prepare(sql).get()) throw new Error(error);
            }
          } finally {
            db.close();
          }
        }`,
            { eval: true, execArgv: [], workerData: { driver, paths, queries: pairQueries("main", "other") } },
          );
          let failure: Error | undefined;
          worker.once("error", (error) => {
            failure = error;
          });
          worker.once("exit", (code) => {
            if (failure) reject(failure);
            else if (code !== 0) reject(new Error(`Catalog pair verification worker exited (${code})`));
            else done();
          });
        }),
    ),
  );
  for (const result of results) if (result.status === "rejected") throw result.reason;
  for (const lease of leases) lease.assertHeld();
  for (const [left, right] of pairs) retainCertifiedPair(pairKey(left.identity, right.identity));
}

/** Production proof leases stay owned by the caller. The resolver only closes its connection. */
export function createProductionMappingResolver(input: {
  components: readonly ProductionMappingComponent[];
  currentGenerationId: string;
  historicalFallbackOrder: readonly string[];
  referencePins?: readonly ProductionReferencePin[];
  /** Source to its retired version, already proven from the user database; no file is left to open. */
  retiredSources?: ReadonlyMap<string, string>;
}) {
  const components = input.components.map((component) =>
      component.kind === "legacy"
        ? { ...component, receipt: structuredClone(component.receipt) }
        : { ...component, manifest: structuredClone(component.manifest) },
    ),
    currentId = input.currentGenerationId;
  const order = [...input.historicalFallbackOrder],
    pinsInput = structuredClone(input.referencePins ?? []);
  assert(components.length > 0 && components.length <= 10, "Production closure supports one through ten components");
  const byId = new Map(
    components.map((component, index) => [component.generationId, { component, alias: index ? `c${index}` : "main" }]),
  );
  assert.equal(byId.size, components.length, "Duplicate production generation identity");
  assert.equal(
    components.filter((component) => component.kind === "legacy").length,
    1,
    "Exactly one preserved legacy component is required",
  );
  const paths = components.map((component) => resolve(component.lease.identity.path).toLowerCase());
  assert.equal(new Set(paths).size, paths.length, "One file cannot have multiple production generation identities");
  assert(byId.has(currentId), "Current production generation is absent");
  assert.equal(new Set(order).size, order.length, "Duplicate production historical fallback");
  assert(
    order.every((id) => byId.has(id) && id !== currentId),
    "Unregistered production historical fallback",
  );
  assert.deepEqual(
    [...order].sort(),
    components
      .map((component) => component.generationId)
      .filter((id) => id !== currentId)
      .sort(),
    "Historical fallback must cover the full retained closure",
  );
  const validateProofs = () => {
    for (const component of components) {
      if (component.kind === "legacy") {
        assert.equal(component.generationId, "legacy-baseline");
        assertLegacyCatalogLease(component.lease, component.receipt);
      } else {
        assert.equal(
          component.generationId,
          component.manifest.generationId,
          "Candidate generation differs from its manifest",
        );
        assertProductionCandidateLease(component.lease, component.manifest);
      }
    }
  };
  validateProofs();
  const held = () => {
    for (const component of components) component.lease.assertHeld();
  };
  const pins = new Map<string, string>();
  for (const pin of pinsInput) {
    assert(
      (pin.family === "image" || pin.family === "source") &&
        (byId.has(pin.generationId) ||
          (pin.family === "source" && input.retiredSources?.get(String(pin.key[0])) === pin.generationId)),
      "Invalid production reference pin",
    );
    assert(
      pin.key.length === (pin.family === "image" ? 2 : 1) &&
        pin.key.every((value, index) =>
          pin.family === "image" && index === 1
            ? typeof value === "number" && Number.isSafeInteger(value) && value >= -1
            : typeof value === "string" && value.length > 0,
        ),
      "Invalid production pin key",
    );
    const key = keyOf(pin.family, pin.key);
    assert(!pins.has(key), "Duplicate production reference pin");
    pins.set(key, pin.generationId);
  }
  const connection = openImmutableCatalog(components[0]!.lease),
    db = connection.sqlite;
  let closed = false;
  try {
    components.slice(1).forEach((component, index) => {
      const probe = openImmutableCatalog(component.lease);
      probe.close();
      db.prepare(`ATTACH DATABASE ? AS c${index + 1}`).run(immutableCatalogUri(component.lease.identity.path));
    });
    db.pragma("query_only=ON");
    const aliases = [...byId.values()].map((value) => value.alias);
    // Conflict checks are a pure function of the two verified files. They cost
    // one full printings join per pair, so retain each passing pair instead of
    // repeating the whole component closure on every import apply.
    for (let i = 0; i < aliases.length; i++)
      for (let j = i + 1; j < aliases.length; j++) {
        const left = components[i]!;
        const right = components[j]!;
        certifyProductionComponentPair(
          { generationId: left.generationId, sha256: left.lease.identity.sha256 },
          { generationId: right.generationId, sha256: right.lease.identity.sha256 },
          () => {
            for (const { sql, error } of pairQueries(aliases[i]!, aliases[j]!)) assert(!db.prepare(sql).get(), error);
          },
        );
      }
    const statements = new Map<string, Database.Statement>();
    const current = byId.get(currentId)!;
    const pair = db.prepare(`SELECT oracle_id,oracle_id_state FROM ${current.alias}.printings WHERE printing_id=?`);
    held();
    return {
      resolve(requirements: readonly Pick<Requirement, "family" | "key">[]): ProductionMappedProof[] {
        assert(!closed, "Production mapping resolver is closed");
        held();
        const proofs: ProductionMappedProof[] = [];
        for (const requirement of requirements) {
          const arity = ["printing-oracle", "finish", "image"].includes(requirement.family) ? 2 : 1;
          assert(
            ["oracle", "printing", "printing-oracle", "finish", "image", "source"].includes(requirement.family) &&
              requirement.key.length === arity &&
              requirement.key.every((value, index) =>
                requirement.family === "image" && index === 1
                  ? typeof value === "number" && Number.isSafeInteger(value) && value >= -1
                  : typeof value === "string" && value.length > 0,
              ),
            "Invalid production dependency key",
          );
          if (requirement.family === "printing-oracle") {
            const row = pair.get(requirement.key[0]) as
              | { oracle_id: string | null; oracle_id_state: string }
              | undefined;
            assert(
              !row || (row.oracle_id_state === "known" && row.oracle_id === requirement.key[1]),
              "Current candidate cannot satisfy a known printing/Oracle identity",
            );
          }
          const pinned = requirement.family === "image" || requirement.family === "source";
          const candidates = pinned
            ? [pins.get(keyOf(requirement.family, requirement.key)) ?? "legacy-baseline"]
            : [currentId, ...order];
          let proof: ProductionMappedProof | undefined;
          for (const generationId of candidates) {
            const component = byId.get(generationId);
            if (!component) {
              // Only a proven retired source passes the pin check above without its version.
              proof = {
                family: "source",
                key: [...requirement.key],
                generationId,
                sourceSnapshotId: String(requirement.key[0]),
                reason: "original-source",
              };
              break;
            }
            const statementKey = JSON.stringify([generationId, requirement.family]);
            let statement = statements.get(statementKey);
            if (!statement) {
              statement = db.prepare(productionMappingQuery(component.alias, requirement.family));
              statements.set(statementKey, statement);
            }
            const row = statement.get(...requirement.key) as { source_snapshot_id: string } | undefined;
            if (!row) continue;
            assert(
              typeof row.source_snapshot_id === "string" && row.source_snapshot_id.length > 0,
              "Missing production dependency provenance",
            );
            proof = {
              family: requirement.family,
              key: [...requirement.key],
              generationId,
              sourceSnapshotId: row.source_snapshot_id,
              reason:
                requirement.family === "image"
                  ? "original-art"
                  : requirement.family === "source"
                    ? "original-source"
                    : generationId === currentId
                      ? "current"
                      : "historical",
            };
            break;
          }
          assert(proof, `Missing production dependency: ${keyOf(requirement.family, requirement.key)}`);
          proofs.push(proof);
        }
        held();
        return proofs;
      },
      close() {
        if (!closed) {
          closed = true;
          connection.close();
        }
      },
    };
  } catch (error) {
    connection.close();
    throw error;
  }
}
