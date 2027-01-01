// Authored proof that the production maintenance store checks the card list
// without writing its immutable identity metadata. The fake client never
// contacts Scryfall and no private store or application data is read.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { ScryfallBulkItem, ScryfallClient } from "../src/scryfall-client.js";
import { createProductionCatalogMaintenanceStore } from "./catalog-production-maintenance.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

const bulkItem: ScryfallBulkItem = {
  id: "40000000-0000-4000-8000-000000000001",
  type: "all_cards",
  name: "Authored All Cards",
  updated_at: "2026-10-01T00:00:00.000Z",
  compressed_size: 1024,
  jsonl_download_uri: "https://data.scryfall.io/never-requested.jsonl.gz",
};

function activeProviderUpdatedAt(userPath: string): string {
  const db = new Database(userPath, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare("SELECT provider_updated_at FROM source_snapshots WHERE status='active'")
      .get() as { provider_updated_at: string | null } | undefined;
    assert(row?.provider_updated_at, "The production fixture must pin a provider date");
    return row.provider_updated_at;
  } finally {
    db.close();
  }
}

function metadataKeys(userPath: string): string[] {
  const db = new Database(userPath, { readonly: true, fileMustExist: true });
  try {
    return (
      db.prepare("SELECT key FROM catalog_store_metadata ORDER BY key").all() as { key: string }[]
    ).map((row) => row.key);
  } finally {
    db.close();
  }
}

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "production catalog maintenance check",
  () => {
    it("keeps the check in memory without touching immutable identity metadata, and reopens cleanly", async () => {
      const root = await mkdtemp(join(tmpdir(), "p788-catalog-check-"));
      try {
        const fixture = await createCommanderProfileSetupFixture(root);
        const pinned = activeProviderUpdatedAt(fixture.handle.legacy.identity.path);
        let providerUpdatedAt = pinned;
        const client = {
          async discoverAllCards() {
            return { ...bulkItem, updated_at: providerUpdatedAt };
          },
        } as unknown as ScryfallClient;
        let store = createProductionCatalogMaintenanceStore(
          fixture.handle,
          undefined,
          undefined,
          undefined,
          { client },
        );
        try {
          const current = await store.check!();
          expect(current.result).toBe("current");
          expect((await store.status()).check).toEqual(current);

          providerUpdatedAt = new Date(Date.parse(pinned) + 86_400_000).toISOString();
          const available = await store.check!();
          expect(available.result).toBe("update-available");
          expect((await store.status()).check).toEqual(available);
        } finally {
          store.close();
        }

        // The identity table is immutable by trigger and validated key-for-key.
        expect(metadataKeys(fixture.handle.userPath)).toEqual([
          "format",
          "origin_user_sha256",
          "store_id",
          "user_schema_version",
        ]);

        // Reopening runs the full startup validation; a new session starts unchecked.
        store = createProductionCatalogMaintenanceStore(fixture.handle);
        try {
          const status = await store.status();
          expect(status.availability).toBe("healthy");
          expect(status.check).toBeNull();
        } finally {
          store.close();
        }
      } finally {
        await removeCommanderProfileSetupFixture(root);
      }
    }, 200_000);
  },
);
