// Authored, temporary fixture helper shared by data/API reader regression tests.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { neutralSocialPolicy } from "@mtg-tool/shared";
import { type DatabaseConnection, openDatabase } from "../src/database.js";
import {
  activateSyntheticCatalog, createSyntheticActivationStore, openSyntheticActivationStore,
  prepareSyntheticActivation, resolveSyntheticActivationSmoke, startSyntheticActivationJob,
} from "./catalog-activation-coordinator.js";
import { createDependencyGenerationFixture } from "./catalog-dependency-generation-fixture.js";
import type { SyntheticGeneration } from "./catalog-dependency-mapping.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { createSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";

/** Additional authored holdings for the collection read/export owner gate. */
export function configureCollectionReaderFixture(connection: DatabaseConnection) {
  connection.sqlite.exec(`
    INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,
      purchase_price_amount,purchase_price_currency,acquired_at,created_at)
    VALUES ('30000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002','nonfoil','near-mint','en',4,'manual','manual',
      '1.2500','EUR','2026-01-02T00:00:00.000Z','2026-09-28');
    INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,created_at)
    VALUES ('30000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000001','etched','unknown','ja',1,'manual','manual','2026-09-28');
    INSERT INTO collection_sources VALUES ('primary-collection','import','2026-09-28','2026-09-28');
    INSERT INTO collection_snapshots VALUES ('reader-collection','primary-collection',NULL,'batch','import-replace','2026-09-28');
    INSERT INTO collection_snapshot_lots VALUES ('reader-collection','old-lot'),('reader-collection','new-lot'),
      ('reader-collection','30000000-0000-4000-8000-000000000001'),
      ('reader-collection','30000000-0000-4000-8000-000000000002');
    INSERT INTO collection_source_heads VALUES ('primary-collection','reader-collection');
  `);
}

/** Minimal immutable deck rows for the split-store deck display/validation gate. */
export function configureDeckReaderFixture(connection: DatabaseConnection) {
  // The synthetic split store is schema-15 shaped, so install the additive deck-token column
  // that the current deck writer expects.
  connection.sqlite.exec("ALTER TABLE deck_versions ADD tokens_json text DEFAULT '[]' NOT NULL");
  const deckId = "60000000-0000-4000-8000-000000000001";
  const versionId = "70000000-0000-4000-8000-000000000001";
  const entryId = "80000000-0000-4000-8000-000000000001";
  const printingId = "20000000-0000-4000-8000-000000000002";
  const exportPrintingId = "20000000-0000-4000-8000-000000000002";
  const oracleId = "10000000-0000-4000-8000-000000000001";
  const preferences = JSON.stringify({
    schemaVersion: 1,
    budget: { state: "unknown", reason: "not-provided" },
    collectionMode: { state: "unknown", reason: "not-provided" },
    availability: { state: "unknown", reason: "not-provided" },
    strategy: { state: "unknown", reason: "not-provided" },
    normalizedStrategyTags: { state: "unknown", reason: "not-provided" },
    powerIntent: { state: "unknown", reason: "not-provided" },
    complexity: { state: "unknown", reason: "not-provided" },
    proxies: { state: "unknown", reason: "not-provided" },
    infiniteCombos: { state: "unknown", reason: "not-provided" },
    tutors: { state: "unknown", reason: "not-provided" },
    reservedList: { state: "unknown", reason: "not-provided" },
    protectedCards: [], dislikedCards: [],
    printingChoices: {
      gameMedium: "paper",
      preferredLanguages: { state: "unknown", reason: "not-provided" },
      allowedFinishes: { state: "unknown", reason: "not-provided" },
      conditions: { state: "unknown", reason: "not-provided" },
    },
    socialPolicy: neutralSocialPolicy(),
  });
  connection.sqlite.exec("PRAGMA foreign_keys=OFF");
  try {
    connection.sqlite.prepare("INSERT INTO decks(id,created_at,deleting) VALUES (?,?,0)").run(deckId, "2026-09-28T00:00:00.000Z");
    connection.sqlite.prepare("INSERT INTO deck_versions(id,deck_id,revision,previous_version_id,created_at,title,format,notes,preferences_json) VALUES (?,?,?,?,?,?,?,?,?)").run(versionId, deckId, 1, null, "2026-09-28T00:00:00.000Z", "A Reader Fixture", "commander-paper-multiplayer", "", preferences);
    connection.sqlite.prepare("INSERT INTO deck_heads(deck_id,active_version_id) VALUES (?,?)").run(deckId, versionId);
    connection.sqlite.prepare("INSERT INTO deck_entries(version_id,entry_id,board,quantity,name,identity_state,oracle_id,printing_state,printing_id,finish_state,finish) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(versionId, entryId, "mainboard", 1, "Fixture Card", "known", oracleId, "printing", exportPrintingId, "exact", "nonfoil");
    connection.sqlite.prepare("INSERT INTO deck_presentations(deck_id,artwork_printing_id,artwork_face_index) VALUES (?,?,?)").run(deckId, printingId, 0);
  } finally { connection.sqlite.exec("PRAGMA foreign_keys=ON"); }
}

export async function createApplicationReaderFixture(directory: string, emptyHead = false,
  configure?: (connection: DatabaseConnection) => void, extraPrintings = 0) {
  await mkdir(directory);
  const source = await createMigrationFixture(directory, true, false, extraPrintings, extraPrintings > 0);
  if (emptyHead || configure) {
    const connection = openDatabase(source);
    try {
      if (emptyHead) connection.sqlite.exec("UPDATE source_snapshots SET status='superseded'");
      configure?.(connection);
    }
    finally { connection.close(); }
  }
  await convertSyntheticSchema15Fixture({ path: source, kind: "newly-generated-synthetic-schema-15-fixture" }, join(directory, "split"));
  const origin = join(directory, "origin");
  await createSyntheticSplitBundle(join(directory, "split"), origin);
  const handle = await createSyntheticActivationStore(origin, join(directory, "store"));
  const db = openSyntheticActivationStore(handle);
  return {
    directory, source, origin, handle, db,
    async candidate(id: string, transform?: (records: Record<string, unknown>[]) => Record<string, unknown>[]) {
      return createDependencyGenerationFixture(directory, id, transform);
    },
    async activate(candidate: SyntheticGeneration, retained: SyntheticGeneration[] = [], pendingOnly = false,
      historicalFallbackOrder = [...retained.map(component => component.generationId), "legacy-baseline"]) {
      const preparation = await prepareSyntheticActivation(db, startSyntheticActivationJob(db),
        { bundleDirectory: origin, candidate, retained, historicalFallbackOrder },
        join(directory, `prepared-${candidate.generationId}`));
      const pending = await activateSyntheticCatalog(db, preparation.ready);
      if (!pendingOnly) await resolveSyntheticActivationSmoke(db, pending.expected);
      return pending;
    },
  };
}
