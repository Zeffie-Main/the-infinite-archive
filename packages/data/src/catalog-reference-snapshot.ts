import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { scanCatalogReferences, type Family, type Requirement } from "./catalog-dependency-inventory.js";
import type { CatalogDependencyProof } from "./catalog-dependency-resolver.js";

type Key = Pick<Requirement, "family" | "key">;
const mappingBatchSize = 256;
/** Preserve JavaScript UTF-16 ordering, including astral characters, in SQLite. */
const order = (text: string) => {
  const bytes = Buffer.allocUnsafe(text.length * 2);
  for (let i = 0; i < text.length; i++) bytes.writeUInt16BE(text.charCodeAt(i), i * 2);
  return bytes;
};

/** Owned SQLite temporary file for inventory_lots/deck_entries and all catalog references;
 * closes/deletes automatically, never writes the user store.
 * Captures every historical reference, deduplicates/sorts exactly like the array
 * inventory, and hashes the same canonical JSON without catalog-sized JS arrays.
 */
export function captureCatalogReferenceSnapshot(user: Database.Database, metadata: readonly string[]) {
  const spool = new Database("");
  let closed = false;
  let proofSpool: Database.Database | undefined;
  try {
    proofSpool = new Database("");
    const proofs = proofSpool;
    proofs.pragma("synchronous=OFF");
    proofs.pragma("cache_size=-4096");
    proofs.exec(
      "CREATE TABLE proofs(family TEXT NOT NULL,key_json TEXT NOT NULL,evidence_json TEXT NOT NULL,PRIMARY KEY(family,key_json))",
    );
    spool.pragma("journal_mode=DELETE");
    spool.pragma("synchronous=OFF");
    spool.pragma("cache_size=-4096");
    // The UTF-16 byte encoder is injective: this key preserves exact JSON deduplication
    // and canonical traversal order without storing a second ordering index.
    spool.exec(`CREATE TABLE refs(family TEXT NOT NULL,key_json TEXT NOT NULL,key_order BLOB NOT NULL,
      reference_json TEXT NOT NULL,reference_order BLOB NOT NULL,PRIMARY KEY(family,key_order,reference_order)) WITHOUT ROWID;
      CREATE TABLE nullable(reference_json TEXT NOT NULL,reference_order BLOB NOT NULL);`);
    const insert = spool.prepare("INSERT OR IGNORE INTO refs VALUES(?,?,?,?,?)");
    const nullable = spool.prepare("INSERT INTO nullable VALUES(?,?)");
    const coverage = spool.transaction(() =>
      scanCatalogReferences(user, metadata, (family, key, reference) => {
        if (key.some((value) => value === null)) {
          const json = JSON.stringify({ ...reference, family, key, state: "nullable-reference" });
          nullable.run(json, order(json));
        } else {
          const keyJson = JSON.stringify(key),
            json = JSON.stringify(reference);
          insert.run(family, keyJson, order(keyJson), json, order(json));
        }
      }),
    )();
    spool.exec("CREATE INDEX nullable_order ON nullable(reference_order);");
    const groups = spool.prepare("SELECT family,key_json FROM refs GROUP BY family,key_order ORDER BY family,key_order");
    const orderedRefs = spool.prepare(
      "SELECT family,key_json,reference_json FROM refs ORDER BY family,key_order,reference_order",
    );
    const digest = createHash("sha256").update('{"requirements":[');
    let count = 0;
    let priorFamily: Family | undefined,
      priorKey: string | undefined,
      referencesInGroup = 0;
    // One ordered traversal retains the exact canonical grouping/reference order.
    // Avoid reopening a SQLite iterator for every distinct catalog key.
    for (const row of orderedRefs.iterate() as Iterable<{ family: Family; key_json: string; reference_json: string }>) {
      if (row.family !== priorFamily || row.key_json !== priorKey) {
        if (count++) digest.update("]},");
        digest.update(`{"family":${JSON.stringify(row.family)},"key":${row.key_json},"references":[`);
        priorFamily = row.family;
        priorKey = row.key_json;
        referencesInGroup = 0;
      }
      if (referencesInGroup++) digest.update(",");
      digest.update(row.reference_json);
    }
    if (count) digest.update("]}");
    digest.update('],"unconstrainedReferences":[');
    let nullableCount = 0;
    for (const row of spool
      .prepare("SELECT reference_json FROM nullable ORDER BY reference_order")
      .iterate() as Iterable<{ reference_json: string }>) {
      if (nullableCount++) digest.update(",");
      digest.update(row.reference_json);
    }
    digest.update('],"tableCoverage":').update(JSON.stringify(coverage)).update("}");
    const inventorySha256 = digest.digest("hex");
    let mapped = false,
      retained = false,
      mappingsSha256: string | undefined;
    function held() {
      assert(!closed, "Catalog reference snapshot is closed");
    }
    function* requirements(): Generator<Key> {
      held();
      for (const row of groups.iterate() as Iterable<{ family: Family; key_json: string }>) {
        held();
        yield { family: row.family, key: JSON.parse(row.key_json) as Key["key"] };
      }
    }
    function* mappings(): Generator<CatalogDependencyProof> {
      held();
      assert(mapped && retained, "Catalog reference snapshot has no retained mappings");
      const query = proofs.prepare("SELECT evidence_json FROM proofs ORDER BY rowid");
      for (const row of query.iterate() as Iterable<{ evidence_json: string }>) {
        held();
        yield JSON.parse(row.evidence_json) as CatalogDependencyProof;
      }
    }
    return {
      inventorySha256,
      requirementsCount: count,
      unconstrainedReferencesCount: nullableCount,
      tableCoverage: coverage,
      requirements,
      mappings,
      map(resolve: (keys: readonly Key[]) => CatalogDependencyProof[], retain = true) {
        held();
        assert(!mapped, "Catalog reference snapshot already mapped");
        const put = proofs.prepare("INSERT INTO proofs VALUES(?,?,?)"),
          digest = createHash("sha256").update("[");
        let n = 0;
        proofs.transaction(() => {
          // The resolver holds its native leases for the entire synchronous batch.
          // Bound JavaScript memory while avoiding a path reopen around each key.
          function mapBatch(keys: Key[]) {
            const values = resolve(keys);
            assert.equal(values.length, keys.length, "Resolver did not prove every reference key exactly once");
            for (let index = 0; index < keys.length; index++) {
              const key = keys[index]!,
                proof = values[index]!;
              assert.deepEqual(
                { family: proof.family, key: proof.key },
                key,
                "Resolver proved a different reference key",
              );
              const json = JSON.stringify(proof);
              if (n++) digest.update(",");
              digest.update(json);
              if (retain) put.run(key.family, JSON.stringify(key.key), json);
            }
          }
          let batch: Key[] = [];
          for (const key of requirements()) {
            batch.push(key);
            if (batch.length === mappingBatchSize) {
              mapBatch(batch);
              batch = [];
            }
          }
          if (batch.length) mapBatch(batch);
        })();
        assert.equal(n, count);
        digest.update("]");
        mappingsSha256 = digest.digest("hex");
        mapped = true;
        retained = retain;
        return mappingsSha256;
      },
      get mappingsSha256() {
        held();
        assert(mapped && mappingsSha256, "Catalog reference snapshot has no mappings");
        return mappingsSha256;
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          spool.close();
        } finally {
          proofs.close();
        }
      },
    };
  } catch (error) {
    try {
      spool.close();
    } finally {
      proofSpool?.close();
    }
    throw error;
  }
}
