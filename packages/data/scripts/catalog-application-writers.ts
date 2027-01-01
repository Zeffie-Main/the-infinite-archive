// Injected synthetic writer; production startup remains schema 15.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { CatalogUserWriteError, type CatalogWriteStore, type DatabaseConnection } from "@mtg-tool/data";
import * as schema from "../src/schema.js";
import { commitSyntheticUserWrite, openSyntheticActivationStore, prepareSyntheticUserWrite,
  readSyntheticActivationState, type SyntheticActivationStore } from "./catalog-activation-coordinator.js";
import { readReferenceToken } from "./catalog-reference-epochs.js";

export function createSyntheticCatalogWriteStore(input: SyntheticActivationStore): CatalogWriteStore {
  const handle = structuredClone(input);
  return { async apply(lease, plan) {
    let db: ReturnType<typeof openSyntheticActivationStore> | undefined;
    let workError: unknown;
    try {
      db = openSyntheticActivationStore(handle);
      const userDatabase = db;
      const reference = readReferenceToken(db);
      const activation = readSyntheticActivationState(db);
      assert.equal(reference.storeId, lease.storeId, "Stale catalog user-write review");
      assert.equal(reference.referenceEpoch, lease.referenceEpoch, "Stale catalog user-write review");
      assert.equal(reference.gateRevision, lease.gateRevision, "Stale catalog user-write review");
      assert.equal(activation.activeGenerationId, lease.generationId, "Stale catalog user-write review");
      assert.equal(activation.activeSetId, lease.dependencySetId, "Stale catalog user-write review");
      assert.equal(activation.activationSequence, lease.activationSequence, "Stale catalog user-write review");
      const registry = structuredClone(plan.registry);
      const pending = await prepareSyntheticUserWrite(db, { reference, activation }, registry,
        join(handle.epochStore.path, "..", "user-write-" + randomUUID()));
      return await commitSyntheticUserWrite(db, pending, () => {
        const ensure = (table: string, row: Record<string, string | number | null>, keys: string[]) => {
          const columns = Object.keys(row);
          const existing = userDatabase.prepare("SELECT * FROM " + table + " WHERE " + keys.map(key => key + "=?").join(" AND "))
            .get(...keys.map(key => row[key])) as Record<string, unknown> | undefined;
          if (existing) {
            assert(columns.every(key => existing[key] === row[key]), "Conflicting local catalog identity");
          } else userDatabase.prepare("INSERT INTO " + table + "(" + columns.join(",") + ") VALUES (" + columns.map(() => "?").join(",") + ")").run(...columns.map(key => row[key]));
        };
        for (const oracle_id of registry.oracles) ensure("catalog_oracle_identities", { oracle_id }, ["oracle_id"]);
        for (const row of registry.printings) ensure("catalog_printing_identities", row, ["printing_id"]);
        for (const row of registry.finishes) ensure("catalog_finish_identities", row, ["printing_id", "finish"]);
        for (const row of registry.images) ensure("catalog_image_identities", row, ["printing_id", "face_index"]);
        for (const row of registry.sources ?? []) ensure("catalog_sources", row, ["source_snapshot_id"]);
        const user: DatabaseConnection = { sqlite: userDatabase, db: drizzle(userDatabase, { schema }), close() { throw new Error("Transaction owns the user connection"); } };
        try { return plan.apply(user); } catch (error) { workError = error; throw error; }
      });
    } catch (error) {
      if (workError !== undefined) throw workError;
      if (error instanceof Error && error.message.includes("Stale")) throw new CatalogUserWriteError("Catalog or user state changed after preview; review again", 409);
      throw new CatalogUserWriteError("Catalog write unavailable; verification or recovery required", 503, { cause: error });
    } finally { db?.close(); }
  } };
}
