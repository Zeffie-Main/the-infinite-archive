import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { maximumCatalogCounter } from "./catalog-reference-control.js";
import type { ProductionReferencePin } from "./catalog-production-mapping.js";

export const productionReferenceOriginsTable = "catalog_reference_origins";
const permissions = new WeakMap<Database.Database, { allowed: boolean }>();

/** New exact image/source keys acquire an immutable origin in the same transaction as their user references. */
export function installProductionReferenceOrigins(db: Database.Database): void {
  db.exec(`CREATE TABLE catalog_reference_origins(family TEXT NOT NULL CHECK(family IN ('image','source')),
    key_json TEXT NOT NULL,generation_id TEXT NOT NULL REFERENCES catalog_store_components(generation_id),
    PRIMARY KEY(family,key_json));
    CREATE TRIGGER production_origin_insert BEFORE INSERT ON catalog_reference_origins BEGIN
      SELECT CASE WHEN catalog_reference_origin_authorized()!=1 THEN RAISE(ABORT,'Catalog reference origin owner required') END;
      SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
        THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
      SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys)!=1 OR (SELECT recursive_triggers FROM pragma_recursive_triggers)!=1
        THEN RAISE(ABORT,'Required catalog writer pragmas disabled') END;
      SELECT CASE WHEN (SELECT reference_epoch FROM catalog_reference_control WHERE id=1)>=${maximumCatalogCounter}
        THEN RAISE(ABORT,'Catalog reference epoch exhausted') END;
      SELECT CASE WHEN NEW.family='image' AND NOT EXISTS(SELECT 1 FROM catalog_image_identities
        WHERE json_array(printing_id,face_index)=NEW.key_json) THEN RAISE(ABORT,'Unregistered image origin') END;
      SELECT CASE WHEN NEW.family='source' AND NOT EXISTS(SELECT 1 FROM catalog_sources
        WHERE json_array(source_snapshot_id)=NEW.key_json) THEN RAISE(ABORT,'Unregistered source origin') END;
    END;
    CREATE TRIGGER production_origin_advance AFTER INSERT ON catalog_reference_origins BEGIN
      UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
    END;`);
  for (const operation of ["UPDATE", "DELETE"])
    db.exec(`CREATE TRIGGER production_origin_${operation.toLowerCase()} BEFORE ${operation}
    ON catalog_reference_origins BEGIN SELECT RAISE(ABORT,'Catalog reference origins are immutable'); END`);
}
export function validateProductionReferenceOrigins(db: Database.Database): void {
  const permission = { allowed: false };
  permissions.set(db, permission);
  db.function("catalog_reference_origin_authorized", () => (permission.allowed ? 1 : 0));
  readProductionReferencePins(db, []);
}
/** An origin row never changes. A requested art pin may differ from it only when the origin's version is retired. */
export function readProductionReferencePins(
  db: Database.Database,
  requested: readonly ProductionReferencePin[],
  retired: ReadonlySet<string> = new Set(),
): ProductionReferencePin[] {
  const result = new Map<string, ProductionReferencePin>();
  for (const pin of requested) {
    const key = JSON.stringify([pin.family, pin.key]);
    assert(!result.has(key), "Duplicate requested reference origin");
    result.set(key, structuredClone(pin));
  }
  for (const row of db
    .prepare("SELECT * FROM catalog_reference_origins ORDER BY family,key_json")
    .iterate() as Iterable<{ family: "image" | "source"; key_json: string; generation_id: string }>) {
    const key: unknown = JSON.parse(row.key_json);
    assert(
      Array.isArray(key) &&
        key.length === (row.family === "image" ? 2 : 1) &&
        typeof key[0] === "string" &&
        key[0].length > 0 &&
        (row.family === "source" || (Number.isSafeInteger(key[1]) && key[1] >= -1)),
      "Malformed persisted reference origin",
    );
    assert.equal(JSON.stringify(key), row.key_json, "Noncanonical persisted reference origin");
    const identity = JSON.stringify([row.family, key]);
    if (row.family === "image" && result.has(identity) && retired.has(row.generation_id)) continue;
    assert(
      !result.has(identity) || result.get(identity)!.generationId === row.generation_id,
      "Cannot rebind an immutable reference origin",
    );
    result.set(identity, { family: row.family, key, generationId: row.generation_id });
  }
  return [...result.values()];
}
/**
 * Pins an empty-user restore carries: only source pins (no image identity rows are copied, so an
 * image origin would be refused) whose component and catalog source row are both copied.
 */
export function carriedEmptyRestorePins(
  pins: readonly ProductionReferencePin[],
  copiedGenerationIds: ReadonlySet<string>,
  copiedSourceIds: ReadonlySet<string>,
): ProductionReferencePin[] {
  return pins.filter(
    (pin) =>
      pin.family === "source" && copiedGenerationIds.has(pin.generationId) && copiedSourceIds.has(String(pin.key[0])),
  );
}

export function registerProductionReferenceOrigin(db: Database.Database, pin: ProductionReferencePin): void {
  const permission = permissions.get(db);
  assert(permission && db.inTransaction, "Reference origin requires a validated owning transaction");
  const existing = db
    .prepare("SELECT generation_id FROM catalog_reference_origins WHERE family=? AND key_json=?")
    .get(pin.family, JSON.stringify(pin.key)) as { generation_id: string } | undefined;
  if (existing) {
    assert.equal(existing.generation_id, pin.generationId, "Cannot rebind an immutable reference origin");
    return;
  }
  permission.allowed = true;
  try {
    db.prepare("INSERT INTO catalog_reference_origins VALUES(?,?,?)").run(
      pin.family,
      JSON.stringify(pin.key),
      pin.generationId,
    );
  } finally {
    permission.allowed = false;
  }
}
