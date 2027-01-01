
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { DeckDocument } from "@mtg-tool/shared";
import { neutralSocialPolicy } from "@mtg-tool/shared";
import { type DatabaseConnection, openDatabase } from "../src/database.js";
import { type DeckFileFormat, prepareDeckFileImport, previewDeckFileImport } from "../src/deck-file-import.js";
import { migrateDatabase } from "../src/migrations.js";

// Synthetic on-disk catalog + representative deck-file fixtures. No private
// collection, deck, database, or source content is read or written.

const DISTINCT = 60;
const ROWS = 100;
const SAMPLES = 7;

const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-bench-"));
const databasePath = join(directory, "bench.sqlite");

const connection = openDatabase(databasePath);
migrateDatabase(connection);

const names = Array.from({ length: DISTINCT }, (_, index) => `Fixture Card ${String(index + 1).padStart(3, "0")}`);
const printingIds = Array.from({ length: DISTINCT }, (_, index) => id("50000000", index + 1));
seedCatalog(connection);

// ManaBox TXT: 100 name-only rows (60 unique + 40 repeats).
const txtLines = ["// MAINBOARD"];
for (let index = 0; index < ROWS; index++) txtLines.push(`1 ${names[index % DISTINCT]}`);
const txtContent = `${txtLines.join("\n")}\n`;

// Deck CSV: 100 exact-printing rows (scryfall id + finish) so the exact path is measured.
const csvLines = ["quantity,name,scryfall_id,board,finish"];
for (let index = 0; index < ROWS; index++) csvLines.push(`1,${names[index % DISTINCT]},${printingIds[index % DISTINCT]},mainboard,nonfoil`);
const csvContent = `${csvLines.join("\n")}\n`;

const results = {
  runtime: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  },
  catalog: { distinctOracleCards: DISTINCT, printings: DISTINCT, snapshot: "bench-active" },
  fixtures: {
    txt: { rows: ROWS, bytes: Buffer.byteLength(txtContent) },
    csv: { rows: ROWS, bytes: Buffer.byteLength(csvContent) },
  },
  samples: SAMPLES,
  previewMilliseconds: { txt: {}, csv: {} } as Record<string, Record<string, number>>,
  applyMilliseconds: { txt: {}, csv: {} } as Record<string, Record<string, number>>,
  applyReuseMilliseconds: { txt: {}, csv: {} } as Record<string, Record<string, number>>,
};

try {
  for (const [label, content, format] of [
    ["txt", txtContent, "manabox-deck-text-v1"],
    ["csv", csvContent, "deck-csv-v1"],
  ] as Array<[string, string, DeckFileFormat]>) {
    // Warm the parse + resolver caches (SQLite page cache) before sampling.
    previewDeckFileImport(connection, content, format);

    const previewDurations: number[] = [];
    const applyDurations: number[] = [];
    const applyReuseDurations: number[] = [];
    for (let sample = 0; sample < SAMPLES; sample++) {
      const previewStartedAt = performance.now();
      const preview = previewDeckFileImport(connection, content, format);
      previewDurations.push(performance.now() - previewStartedAt);

      let entryCounter = 0;
      const input: Parameters<typeof prepareDeckFileImport>[1] = {
        content,
        format,
        sourceContentSha256: preview.sourceContentSha256,
        expectedCatalogSnapshotId: activeSnapshotId(connection),
        choices: [],
        deckId: id("10000000", sample + 1) as DeckDocument["deckId"],
        deckCreatedAt: "2026-09-18T12:00:00.000Z",
        versionId: id("20000000", sample + 1) as DeckDocument["version"]["versionId"],
        versionCreatedAt: "2026-09-18T12:00:00.000Z",
        title: `Bench deck ${label}`,
        notes: "",
        preferences: preferences(),
        createEntryId: () => id("30000000", sample * 10_000 + entryCounter++),
        createUnresolvedId: () => id("60000000", sample * 10_000 + entryCounter++),
      };
      const applyStartedAt = performance.now();
      prepareDeckFileImport(connection, input);
      applyDurations.push(performance.now() - applyStartedAt);

      const reuseStartedAt = performance.now();
      prepareDeckFileImport(connection, input, preview);
      applyReuseDurations.push(performance.now() - reuseStartedAt);
    }

    results.previewMilliseconds[label] = summarize(previewDurations);
    results.applyMilliseconds[label] = summarize(applyDurations);
    results.applyReuseMilliseconds[label] = summarize(applyReuseDurations);
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  connection.close();
  await rm(directory, { recursive: true, force: true });
}

function summarize(sortedValues: number[]): Record<string, number> {
  const sorted = [...sortedValues].sort((left, right) => left - right);
  return { median: percentile(sorted, 50), p95: percentile(sorted, 95), min: round(sorted[0]!), max: round(sorted.at(-1)!) };
}

function percentile(sortedValues: number[], requestedPercentile: number): number {
  if (sortedValues.length === 0) return 0;
  const index = Math.ceil((requestedPercentile / 100) * sortedValues.length) - 1;
  return round(sortedValues[Math.max(0, index)]!);
}

function round(value: number): number {
  return Number(value.toFixed(3));
}

function id(prefix: string, index: number): string {
  return `${prefix}-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function activeSnapshotId(connection: DatabaseConnection): string {
  const active = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as { id: string } | undefined;
  return active?.id ?? "";
}

function preferences() {
  const unknown = { state: "unknown", reason: "not-provided" } as const;
  return {
    schemaVersion: 1 as const,
    budget: unknown,
    collectionMode: unknown,
    availability: unknown,
    strategy: unknown,
    normalizedStrategyTags: unknown,
    powerIntent: unknown,
    complexity: unknown,
    proxies: unknown,
    infiniteCombos: unknown,
    tutors: unknown,
    reservedList: unknown,
    protectedCards: [],
    dislikedCards: [],
    printingChoices: { gameMedium: "paper" as const, preferredLanguages: unknown, allowedFinishes: unknown, conditions: unknown },
    socialPolicy: neutralSocialPolicy(),
  };
}

function seedCatalog(connection: DatabaseConnection): void {
  const snapshot = "40000000-0000-4000-8000-000000000001";
  const statements: string[] = [];
  statements.push(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason,
      retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      '${snapshot}', 'scryfall', 'all_cards', '2026-09-18T12:00:00.000Z', 'known', NULL,
      '2026-09-18T12:00:01.000Z', '${"a".repeat(64)}', 'bench-v1', 'active'
    );
  `);
  for (let index = 0; index < DISTINCT; index++) {
    const oracleId = id("40000000", index + 1);
    const printingId = printingIds[index]!;
    const name = names[index]!;
    const normalized = name.toLocaleLowerCase("en-US");
    statements.push(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${oracleId}', '${name}', 'normal', '[]', 1, '${snapshot}');
      INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
      VALUES ('${oracleId}', 'primary', -1, '${name}', '${normalized}', '${snapshot}');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason, games_json,
        schema_version, source_snapshot_id
      ) VALUES (
        '${printingId}', '${oracleId}', 'known', NULL, '${name}', 'tst', 'Bench Set',
        '${String(index + 1).padStart(3, "0")}', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}'
      );
      INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id)
      VALUES ('${printingId}', '${name}', '${normalized}', 'en', '${snapshot}');
      INSERT INTO printing_finishes (printing_id, finish) VALUES ('${printingId}', 'nonfoil');
    `);
  }
  connection.sqlite.exec(statements.join("\n"));
}
