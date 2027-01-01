// Synthetic storage fixture only. No profile installation service, source fetch,
// application configuration, or user-supplied database path is used.
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { stageScryfallCatalog } from "../src/catalog-staging.js";
import { openDatabase } from "../src/database.js";

export async function createMigrationFixture(directory: string, validProfile = false, skipRulesProfile = false, comparisonPrintings = 0, distinctCards = false): Promise<string> {
  // distinctCards (real-size measurement only) spreads printings over oracles and sets and lifts the 5000 cap.
  if (!Number.isInteger(comparisonPrintings) || comparisonPrintings < 0 || comparisonPrintings > (distinctCards ? 150_000 : 5000)) throw new Error("Authored comparison printing count outside fixture boundary");
  let fixture = await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
  if (comparisonPrintings) {
    const authored: unknown = JSON.parse(fixture.toString("utf8").split("\n")[0]!);
    if (!authored || typeof authored !== "object") throw new Error("Authored catalog seed required");
    const rows = Array.from({ length: comparisonPrintings }, (_, i) =>
      JSON.stringify({
        ...authored,
        id: randomUUID(),
        collector_number: `ia83-${i}`,
        ...(distinctCards && { oracle_id: `10000000-0000-4000-8000-${(Math.floor(i / 6) + 1000).toString(16).padStart(12, "0")}`, set: `s${i % 400}` }),
      }));
    fixture = Buffer.concat([fixture, Buffer.from("\n" + rows.join("\n") + "\n")]);
  }
  const compressed = gzipSync(fixture);
  const archivePath = join(directory, "fixture.gz");
  const path = join(directory, "fixture.sqlite");
  await writeFile(archivePath, compressed, { flag: "wx" });
  const report = await stageScryfallCatalog({
    historicalSchema15Fixture: true,
    compressedFilePath: archivePath,
    compressedSha256: createHash("sha256").update(compressed).digest("hex"),
    stagingDatabasePath: path, minimumRecords: 1, batchSize: comparisonPrintings > 5000 ? 1000 : comparisonPrintings ? 100 : 2,
    retrievedAt: "2026-09-28T00:00:00.000Z",
    bulkItem: { id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Offline fixture",
      updated_at: "2026-09-28T00:00:00.000Z", compressed_size: compressed.length,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-fixture.gz" },
  });
  const db = openDatabase(path);
  const oracle = "10000000-0000-4000-8000-000000000001";
  const printing = "20000000-0000-4000-8000-000000000001";
  try {
    db.sqlite.prepare("UPDATE source_snapshots SET status='active' WHERE id=?").run(report.snapshotId);
    db.sqlite.exec(`
      INSERT INTO source_snapshots(id,provider,feed,provider_updated_state,provider_updated_reason,
        retrieved_at,content_sha256,source_schema,status)
      VALUES ('legacy-source','fixture','all_cards','unknown','not-provided','2026-09-27T00:00:00.000Z',
        '${"b".repeat(64)}','fixture-legacy','superseded');
      UPDATE printing_images SET source_snapshot_id='legacy-source' WHERE printing_id='${printing}' AND face_index=1;
      INSERT INTO price_observations(printing_id,finish,currency,amount_text,amount_state,amount_reason,
        provider,basis,availability_state,availability_reason,observed_at,source_snapshot_id)
      VALUES ('${printing}','foil','USD',NULL,'unknown','not-provided','fixture','daily-estimate',
        'unknown','not-provided','2026-09-27T00:00:00.000Z','legacy-source');
      INSERT INTO import_batches(id,source_namespace,content_sha256,source_content_sha256,adapter_version,status,created_at,applied_at)
      VALUES ('batch','fixture','${"c".repeat(64)}','${"d".repeat(64)}','fixture-v1','applied','2026-09-28','2026-09-28');
      INSERT INTO import_rows VALUES ('batch',1,'{"quantity":"2"}','matched','{"method":"printing-id"}','${oracle}','${printing}');
      INSERT INTO import_rows VALUES ('batch',2,'{"name":"unresolved fixture"}','unresolved','{}',NULL,NULL);
      INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,
        source_namespace,import_batch_id,import_row_ordinal,purchase_price_amount,purchase_price_currency,created_at)
      VALUES ('old-lot','${oracle}','${printing}','foil','near-mint','ja',2,'import','fixture','batch',1,'4.5000','USD','2026-09-28');
      INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,created_at)
      VALUES ('new-lot','${oracle}','${printing}','foil','unknown','ja',3,'manual','manual','2026-09-28');
      INSERT INTO collection_sources VALUES ('fixture','import','2026-09-28','2026-09-28');
      INSERT INTO collection_snapshots VALUES ('old-collection','fixture',NULL,'batch','import-replace','2026-09-28');
      INSERT INTO collection_snapshots VALUES ('new-collection','fixture','old-collection','batch','import-replace','2026-09-28');
      INSERT INTO collection_snapshot_lots VALUES ('old-collection','old-lot'),('new-collection','new-lot');
      INSERT INTO collection_source_heads VALUES ('fixture','new-collection');
      INSERT INTO decks VALUES ('deck','2026-09-28',0);
      INSERT INTO deck_versions (id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json)
        VALUES ('v1','deck',1,NULL,'2026-09-28','Fixture','commander-paper-multiplayer','','{}');
      INSERT INTO deck_versions (id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json)
        VALUES ('v2','deck',2,'v1','2026-09-28','Fixture revised','commander-paper-multiplayer','','{}');
      INSERT INTO deck_heads VALUES ('deck','v2');
      INSERT INTO deck_entries(version_id,entry_id,board,quantity,name,identity_state,oracle_id,printing_state,printing_id,finish_state,finish)
      VALUES ('v1','entry','mainboard',1,'Fixture','known','${oracle}','printing','${printing}','exact','foil');
      INSERT INTO deck_entries(version_id,entry_id,board,quantity,name,identity_state,unresolved_id,unknown_reason,printing_state)
      VALUES ('v2','entry','mainboard',1,'Unresolved fixture','unknown','unresolved','not-provided','unlocked');
      INSERT INTO deck_entries(version_id,entry_id,board,quantity,name,identity_state,oracle_id,printing_state,printing_id,finish_state,finish)
      VALUES ('v2','locked-entry','mainboard',1,'Fixture','known','${oracle}','printing','${printing}','exact','foil');
      INSERT INTO deck_presentations VALUES ('deck','${printing}',1);
    `);
    if (skipRulesProfile) {
      // Explicit empty profile state for authored initial-install setup proofs.
    } else if (validProfile) {
      const profile = {
        schemaVersion: 1, profileId: "fixture-profile", format: "commander-paper-multiplayer",
        effectiveDate: "2026-09-28", updatePolicy: "new-profile-on-source-change",
        sources: (["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"] as const).map((kind, index) => ({
          kind, url: `https://rules.example.test/${kind}`, retrievedAt: "2026-09-28T00:00:00.000Z",
          declaredEffectiveDate: "2026-09-28", contentSha256: String(index + 1).repeat(64),
        })),
        bannedOracleIds: { state: "known", value: [oracle] }, companionBannedOracleIds: { state: "known", value: [] },
      };
      const installed = {
        schemaVersion: 1, artifactSha256: "e".repeat(64), catalogSourceSnapshotId: report.snapshotId,
        installedAt: "2026-09-28T00:00:00.000Z", profile,
        bannedCards: [{ englishName: "Fixture Dawn // Fixture Dusk", oracleId: oracle }],
        conditionalRestrictions: [],
      };
      db.sqlite.prepare("INSERT INTO commander_rules_profiles VALUES (?,?,?,?,?,?,?,?,?)").run(
        "fixture-profile", 1, "commander-paper-multiplayer", "2026-09-28", "e".repeat(64), report.snapshotId,
        JSON.stringify({ schemaVersion: 1, profileId: "fixture-profile" }), JSON.stringify(installed), "2026-09-28T00:00:00.000Z",
      );
      db.sqlite.prepare("INSERT INTO commander_rules_profile_heads VALUES (?,?,?)").run("commander-paper-multiplayer", "fixture-profile", "2026-09-28");
    } else {
      db.sqlite.prepare("INSERT INTO commander_rules_profiles VALUES ('fixture-profile',1,'commander-paper-multiplayer','2026-09-27',?,?,?,?,?)").run(
        "e".repeat(64), "legacy-source", "{\"fixture\":true}", "{\"fixture\":true}", "2026-09-28",
      );
      db.sqlite.prepare("INSERT INTO commander_rules_profile_heads VALUES ('commander-paper-multiplayer','fixture-profile','2026-09-28')").run();
    }
  } finally { db.close(); }
  return path;
}
