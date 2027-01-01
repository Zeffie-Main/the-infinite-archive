import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import type { Family, Requirement } from "./catalog-dependency-inventory.js";

const queries: Record<Family, string> = {
  oracle: "SELECT oracle_id,source_snapshot_id FROM oracle_cards WHERE oracle_id=?",
  printing: "SELECT printing_id,oracle_id,oracle_id_state,source_snapshot_id FROM printings WHERE printing_id=?",
  "printing-oracle": "SELECT printing_id,oracle_id,oracle_id_state,source_snapshot_id FROM printings WHERE printing_id=? AND oracle_id=?",
  finish: `SELECT f.printing_id,f.finish,p.source_snapshot_id FROM printing_finishes f
    JOIN printings p ON p.printing_id=f.printing_id WHERE f.printing_id=? AND f.finish=?`,
  image: "SELECT printing_id,face_index,source_snapshot_id FROM printing_images WHERE printing_id=? AND face_index=?",
  source: `SELECT id,provider,feed,provider_updated_at,provider_updated_state,provider_updated_reason,
    retrieved_at,content_sha256,source_schema FROM source_snapshots WHERE id=?`,
};
export interface CatalogDependencyProof {
  family: Family; key: (string | number)[]; generationId: string; sourceSnapshotId: string;
}
/** Indexed evidence for new keys from a connection whose component proof lease is held by the caller. */
export function createCatalogDependencyResolver(db: Database.Database, generationId: string) {
  assert(generationId, "Missing catalog generation identity");
  const statements = new Map<Family, Database.Statement>();
  return (requirements: readonly Pick<Requirement, "family" | "key">[]): CatalogDependencyProof[] => {
    const proofs: CatalogDependencyProof[] = [];
    for (const requirement of requirements) {
      const arity = ["printing-oracle", "finish", "image"].includes(requirement.family) ? 2 : 1;
      assert(Object.hasOwn(queries, requirement.family) && requirement.key.length === arity && requirement.key.every((value, index) =>
        requirement.family === "image" && index === 1
          ? typeof value === "number" && Number.isSafeInteger(value) && value >= -1
          : typeof value === "string" && value.length > 0), `Invalid catalog dependency key: ${JSON.stringify([requirement.family, requirement.key])}`);
      let statement = statements.get(requirement.family);
      if (!statement) { statement = db.prepare(queries[requirement.family]); statements.set(requirement.family, statement); }
      const row = statement.get(...requirement.key) as { id?: string; source_snapshot_id?: string; oracle_id_state?: string } | undefined;
      assert(row, `Missing catalog dependency: ${JSON.stringify([requirement.family, requirement.key])}`);
      if (requirement.family === "printing-oracle") assert.equal(row.oracle_id_state, "known", "Unknown Oracle identity cannot satisfy a known dependency");
      const sourceSnapshotId = requirement.family === "source" ? row.id : row.source_snapshot_id;
      assert(typeof sourceSnapshotId === "string" && sourceSnapshotId.length > 0, "Missing dependency provenance");
      proofs.push({ family: requirement.family, key: [...requirement.key], generationId, sourceSnapshotId });
    }
    return proofs;
  };
}
