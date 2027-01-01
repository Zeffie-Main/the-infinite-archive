import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import {
  type Printing,
  type CommanderCatalogLegalityProjection,
  type SourceSnapshotRef,
  sourceSnapshotRefSchema,
} from "@mtg-tool/shared";
import { z } from "zod";
import { assertDatabaseIntegrity, sha256File } from "./backup.js";
import { normalizeCatalogName } from "./catalog-search.js";
import {
  SCRYFALL_ALL_CARDS_FEED,
  SCRYFALL_CATALOG_PROVIDER,
  SCRYFALL_CATALOG_SOURCE_SCHEMA,
} from "./catalog-source.js";
import { normalizeScryfallCommanderCatalogFacts } from "./commander-catalog-normalize.js";
import { COMMANDER_CATALOG_FACT_SCHEMA_VERSION } from "./commander-catalog-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { readGzipJsonLines } from "./gzip-jsonl.js";
import { migrateDatabase, migrateSchema15Fixture } from "./migrations.js";
import type { ScryfallBulkItem } from "./scryfall-client.js";
import { type NormalizedScryfallCard, normalizeScryfallCard } from "./scryfall-normalize.js";

export interface StageCatalogOptions {
  /** Only historical conversion fixtures may request the frozen schema-15 authority. */
  historicalSchema15Fixture?: boolean;
  compressedFilePath: string;
  compressedSha256: string;
  stagingDatabasePath: string;
  bulkItem: ScryfallBulkItem;
  retrievedAt?: string;
  minimumRecords?: number;
  /** Largest share of lines that may be rejected and quarantined before staging aborts; default 1%. */
  maximumRejectedFraction?: number;
  batchSize?: number;
  maximumLineBytes?: number;
  maximumUncompressedBytes?: number;
  signal?: AbortSignal;
  /**
   * Receives the measured number of records processed so far. The feed carries no
   * authoritative record total, so this is deliberately count-only: the minimum
   * record threshold is a validation floor, never a progress total. Coalesced by
   * `progressRecordInterval`, with the exact final count always delivered.
   */
  onProgress?: (recordsRead: number) => void;
  /** Minimum record delta between progress publications (deterministic in tests). */
  progressRecordInterval?: number;
  /** Called once the record read finishes and validation work begins. */
  onValidating?: () => void;
}

export interface StagedCatalogReport {
  stagingDatabasePath: string;
  snapshotId: string;
  contentSha256: string;
  recordsRead: number;
  /** Lines quarantined as rejects instead of staged; `rejects` lists the first few. */
  rejectedLines: number;
  rejects: Array<{ lineNumber: number; reason: string }>;
  oracleCards: number;
  printings: number;
  unresolvedOraclePrintings: number;
  priceObservations: number;
  printingImages: number;
  printingTextFaces: number;
  commanderLegalityFacts: number;
  relatedParts: number;
  unresolvedRelatedParts: number;
}

export interface StagedNormalizedScryfallCard extends NormalizedScryfallCard {
  commanderLegalityProjection?: CommanderCatalogLegalityProjection;
}

export async function stageScryfallCatalog(options: StageCatalogOptions): Promise<StagedCatalogReport> {
  const startedAt = performance.now();
  let markedAt = startedAt;
  // One line per measured stage, so the idle-PC run can name the slow step.
  // stderr keeps machine-readable stdout (script receipts) parseable.
  const mark = (stage: string, milliseconds = performance.now() - markedAt): void => {
    try {
      console.error(`[catalog] staging:${stage} ${Math.round(milliseconds)} ms`);
    } catch {
      // Diagnostic logging must never fail a staging run.
    }
    markedAt = performance.now();
  };
  await assertDatabasePathAbsent(options.stagingDatabasePath);
  const fileStats = await stat(options.compressedFilePath);
  if (fileStats.size !== options.bulkItem.compressed_size) {
    throw new Error("Downloaded bulk file size no longer matches discovery metadata.");
  }
  const actualHash = await sha256File(options.compressedFilePath);
  if (actualHash !== options.compressedSha256) {
    throw new Error("Downloaded bulk file hash changed before staging.");
  }
  mark("verify-archive");

  const snapshotId = randomUUID();
  const retrievedAt = options.retrievedAt ?? new Date().toISOString();
  const source = sourceSnapshotRefSchema.parse({
    schemaVersion: 1,
    snapshotId,
    provider: SCRYFALL_CATALOG_PROVIDER,
    feed: SCRYFALL_ALL_CARDS_FEED,
    providerUpdatedAt: { state: "known", value: options.bulkItem.updated_at },
    retrievedAt,
    contentSha256: actualHash,
    sourceSchema: SCRYFALL_CATALOG_SOURCE_SCHEMA,
  });

  let connection: DatabaseConnection | undefined;
  let succeeded = false;
  try {
    connection = openDatabase(options.stagingDatabasePath);
    if (options.historicalSchema15Fixture) migrateSchema15Fixture(connection);
    else migrateDatabase(connection);
    insertStagingSnapshot(connection, source);
    const writeBatch = createBatchWriter(connection);
    mark("open-schema");
    const batchSize = options.batchSize ?? 1_000;
    const batch: StagedNormalizedScryfallCard[] = [];
    let recordsRead = 0;
    const progressInterval = Math.max(1, options.progressRecordInterval ?? 5_000);
    let reportedRecords = 0;
    const maximumRejectedFraction = options.maximumRejectedFraction ?? 0.01;
    let rejectedLines = 0;
    const rejects: StagedCatalogReport["rejects"] = [];
    let firstRejection: Error | undefined;
    const rejectLine = (lineNumber: number, error: Error): void => {
      rejectedLines += 1;
      firstRejection ??= error;
      if (rejects.length < 20) rejects.push({ lineNumber, reason: error.message });
    };
    const rejectionsExceedLimit = (): boolean =>
      rejectedLines > maximumRejectedFraction * (recordsRead + rejectedLines);
    // Batch inserts are interleaved with the read, so measure them separately:
    // the read step then excludes the time SQLite spent writing.
    let batchWriteMs = 0;
    const writeBatchTimed = (records: StagedNormalizedScryfallCard[]): void => {
      const writeStartedAt = performance.now();
      writeBatch(records);
      batchWriteMs += performance.now() - writeStartedAt;
    };
    const readStartedAt = performance.now();

    for await (const line of readGzipJsonLines(options.compressedFilePath, {
      maximumLineBytes: options.maximumLineBytes,
      maximumUncompressedBytes: options.maximumUncompressedBytes,
      signal: options.signal,
    })) {
      options.signal?.throwIfAborted();
      let raw: unknown;
      try {
        raw = JSON.parse(line.text);
      } catch (error) {
        rejectLine(line.lineNumber, new Error(`Catalog line ${line.lineNumber} is not valid JSON.`, { cause: error }));
        continue;
      }
      try {
        batch.push({
          ...normalizeScryfallCard(raw, source),
          commanderLegalityProjection: normalizeScryfallCommanderCatalogFacts(raw, source) ?? undefined,
        });
      } catch (error) {
        rejectLine(
          line.lineNumber,
          new Error(`Catalog line ${line.lineNumber} failed card validation${validationFailureDetail(error)}.`, {
            cause: error,
          }),
        );
        continue;
      }
      recordsRead += 1;
      if (batch.length >= batchSize) {
        writeBatchTimed(batch);
        batch.length = 0;
      }
      if (options.onProgress && recordsRead - reportedRecords >= progressInterval) {
        reportedRecords = recordsRead;
        options.onProgress(recordsRead);
      }
    }
    // shortcut: the limit is judged against the whole read, so a feed that is all bad still streams to the end.
    if (rejectionsExceedLimit()) throw firstRejection;
    if (batch.length > 0) writeBatchTimed(batch);
    // The read is complete; the final count is delivered exactly once and the
    // phase moves on to the checks that have no per-item counter.
    if (options.onProgress && recordsRead !== reportedRecords) options.onProgress(recordsRead);
    mark("read-normalize", performance.now() - readStartedAt - batchWriteMs);
    mark("batch-inserts", batchWriteMs);
    options.onValidating?.();
    resolveRelatedParts(connection);
    mark("resolve-relations");
    finalizeCommanderCatalogFacts(connection, snapshotId);
    mark("finalize-facts");

    const minimumRecords = options.minimumRecords ?? 1;
    if (recordsRead < minimumRecords) {
      throw new Error(`Catalog contains ${recordsRead} records; expected at least ${minimumRecords}.`);
    }
    assertDatabaseIntegrity(connection.sqlite);
    mark("integrity-check");
    const counts = catalogCounts(connection);
    if (counts.printings !== recordsRead) {
      throw new Error(
        `Catalog contained duplicate printing identifiers: ${recordsRead} rows became ${counts.printings} printings.`,
      );
    }
    if (counts.oracleCards === 0) throw new Error("Catalog contains no Oracle identities.");
    connection.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    mark("counts-checkpoint");
    succeeded = true;
    return {
      stagingDatabasePath: options.stagingDatabasePath,
      snapshotId,
      contentSha256: actualHash,
      recordsRead,
      rejectedLines,
      rejects,
      ...counts,
    };
  } finally {
    connection?.close();
    mark("total", performance.now() - startedAt);
    if (!succeeded) await removeDatabaseFiles(options.stagingDatabasePath);
  }
}

function validationFailureDetail(error: unknown): string {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    if (issue) {
      const path = issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
      return `: ${issue.message}${path}`;
    }
  }
  return error instanceof Error && error.message ? `: ${error.message}` : "";
}

function insertStagingSnapshot(connection: DatabaseConnection, source: SourceSnapshotRef): void {
  connection.sqlite
    .prepare(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (?, ?, ?, ?, 'known', NULL, ?, ?, ?, 'staging')
    `)
    .run(
      source.snapshotId,
      source.provider,
      source.feed,
      source.providerUpdatedAt.state === "known" ? source.providerUpdatedAt.value : null,
      source.retrievedAt,
      source.contentSha256,
      source.sourceSchema,
    );
  connection.sqlite
    .prepare(`
      INSERT INTO commander_catalog_fact_snapshots (
        source_snapshot_id, schema_version, fact_count
      ) VALUES (?, ?, 0)
    `)
    .run(source.snapshotId, COMMANDER_CATALOG_FACT_SCHEMA_VERSION);
}

function createBatchWriter(connection: DatabaseConnection): (records: StagedNormalizedScryfallCard[]) => void {
  const sqlite = connection.sqlite;
  const upsertOracle = sqlite.prepare(`
    INSERT INTO oracle_cards (
      oracle_id, name, layout, color_identity_json, mana_value, mana_value_state, mana_value_reason, schema_version, source_snapshot_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (oracle_id) DO UPDATE SET
      name = excluded.name,
      layout = excluded.layout,
      color_identity_json = excluded.color_identity_json,
      mana_value = excluded.mana_value,
      mana_value_state = excluded.mana_value_state,
      mana_value_reason = excluded.mana_value_reason,
      schema_version = excluded.schema_version,
      source_snapshot_id = excluded.source_snapshot_id
  `);
  const deleteFaces = sqlite.prepare("DELETE FROM card_faces WHERE oracle_id = ?");
  const insertFace = sqlite.prepare(`
    INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, ?, ?, ?)
  `);
  const upsertCommanderLegalityFacts = sqlite.prepare(`
    INSERT INTO commander_catalog_facts (
      source_snapshot_id, oracle_id, schema_version, facts_json
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT (source_snapshot_id, oracle_id) DO UPDATE SET
      schema_version = excluded.schema_version,
      facts_json = excluded.facts_json
  `);
  const deleteOracleAliases = sqlite.prepare("DELETE FROM oracle_name_aliases WHERE oracle_id = ?");
  const insertOracleAlias = sqlite.prepare(`
    INSERT INTO oracle_name_aliases (
      oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  // The schema-15 production candidate keeps its frozen printing/alias shape;
  // the same writer must keep filling it without the newer flavor facts.
  const flavorFactsSupported = Boolean(
    sqlite.prepare("SELECT 1 FROM pragma_table_info('printings') WHERE name = 'flavor_name'").get() &&
      sqlite.prepare("SELECT 1 FROM pragma_table_info('printing_name_aliases') WHERE name = 'alias_kind'").get(),
  );
  const flagColumns = [
    "promo",
    "promo_types_json",
    "full_art",
    "border_color",
    "frame_effects_json",
    "set_type",
    "variation",
  ];
  const flagsSupported = Boolean(
    sqlite.prepare("SELECT 1 FROM pragma_table_info('printings') WHERE name = 'set_type'").get(),
  );
  const printingColumns = [
    "printing_id",
    "oracle_id",
    "oracle_id_state",
    "oracle_id_reason",
    "name",
    ...(flavorFactsSupported ? ["flavor_name"] : []),
    "set_code",
    "set_name",
    "collector_number",
    "language",
    "released_at",
    "released_at_state",
    "released_at_reason",
    "rarity",
    "rarity_state",
    "rarity_reason",
    "games_json",
    ...(flagsSupported ? flagColumns : []),
    "schema_version",
    "source_snapshot_id",
  ];
  const upsertPrinting = sqlite.prepare(`
    INSERT INTO printings (
      ${printingColumns.join(", ")}
    ) VALUES (${printingColumns.map(() => "?").join(", ")})
    ON CONFLICT (printing_id) DO UPDATE SET
      ${printingColumns
        .filter((column) => column !== "printing_id")
        .map((column) => `${column} = excluded.${column}`)
        .join(",\n      ")}
  `);
  const deletePrices = sqlite.prepare("DELETE FROM price_observations WHERE printing_id = ?");
  const deleteImages = sqlite.prepare("DELETE FROM printing_images WHERE printing_id = ?");
  const insertImage = sqlite.prepare(`
    INSERT INTO printing_images (
      printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
      normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteTextFaces = sqlite.prepare("DELETE FROM printing_face_facts WHERE printing_id = ?");
  const insertTextFace = sqlite.prepare(`
    INSERT INTO printing_face_facts (
      printing_id, face_index, printed_text, printed_text_state, printed_text_reason,
      flavor_text, flavor_text_state, flavor_text_reason, source_snapshot_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deletePrintingAlias = sqlite.prepare("DELETE FROM printing_name_aliases WHERE printing_id = ?");
  const insertPrintingAlias = sqlite.prepare(
    flavorFactsSupported
      ? `INSERT INTO printing_name_aliases (
      printing_id, alias_kind, face_index, name, normalized_name, language, source_snapshot_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      : `INSERT INTO printing_name_aliases (
      printing_id, name, normalized_name, language, source_snapshot_id
    ) VALUES (?, ?, ?, ?, ?)`,
  );
  const deleteRelations = sqlite.prepare("DELETE FROM card_relations WHERE source_printing_id = ?");
  const insertRelation = sqlite.prepare(`
    INSERT INTO card_relations (
      source_printing_id, related_scryfall_id, component, related_name,
      related_normalized_name, related_type_line, related_uri, related_printing_id, resolution_state,
      resolution_reason, source_snapshot_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'unresolved', 'not-in-snapshot', ?)
  `);
  const deleteFinishes = sqlite.prepare("DELETE FROM printing_finishes WHERE printing_id = ?");
  const insertFinish = sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, ?)");
  const insertPrice = sqlite.prepare(`
    INSERT INTO price_observations (
      printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
      provider, basis, provider_item_id, purchase_uri, availability_state, available,
      availability_reason, observed_at, source_snapshot_id
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, 'unknown', NULL,
      'not-provided', ?, ?)
  `);

  return sqlite.transaction((records: StagedNormalizedScryfallCard[]) => {
    for (const {
      oracleCard,
      printing,
      printedName,
      flavorName,
      flavorAliases,
      relatedParts,
      commanderLegalityProjection,
    } of records) {
      if (oracleCard) {
        upsertOracle.run(
          oracleCard.oracleId,
          oracleCard.name,
          oracleCard.layout,
          JSON.stringify(oracleCard.colorIdentity),
          oracleCard.manaValue?.state === "known" ? oracleCard.manaValue.value : null,
          oracleCard.manaValue?.state ?? "unknown",
          oracleCard.manaValue?.state === "unknown" ? oracleCard.manaValue.reason : null,
          oracleCard.schemaVersion,
          oracleCard.source.snapshotId,
        );
        deleteFaces.run(oracleCard.oracleId);
        deleteOracleAliases.run(oracleCard.oracleId);
        insertOracleAlias.run(
          oracleCard.oracleId,
          "primary",
          -1,
          oracleCard.name,
          normalizeCatalogName(oracleCard.name),
          oracleCard.source.snapshotId,
        );
        for (const face of oracleCard.faces) {
          insertFace.run(oracleCard.oracleId, face.faceIndex, face.name, JSON.stringify(face));
          insertOracleAlias.run(
            oracleCard.oracleId,
            "face",
            face.faceIndex,
            face.name,
            normalizeCatalogName(face.name),
            oracleCard.source.snapshotId,
          );
        }
        if (!commanderLegalityProjection) {
          throw new Error(`Playable Oracle identity ${oracleCard.oracleId} has no Commander catalog projection.`);
        }
        upsertCommanderLegalityFacts.run(
          commanderLegalityProjection.sourceSnapshotId,
          commanderLegalityProjection.oracleId,
          commanderLegalityProjection.schemaVersion,
          JSON.stringify(commanderLegalityProjection),
        );
      }

      upsertPrinting.run(
        printing.printingId,
        printing.oracleId.state === "known" ? printing.oracleId.value : null,
        printing.oracleId.state,
        printing.oracleId.state === "unknown" ? printing.oracleId.reason : null,
        printing.name,
        ...(flavorFactsSupported ? [flavorName ?? null] : []),
        printing.setCode,
        printing.setName,
        printing.collectorNumber,
        printing.language,
        printing.releasedAt.state === "known" ? printing.releasedAt.value : null,
        printing.releasedAt.state,
        printing.releasedAt.state === "unknown" ? printing.releasedAt.reason : null,
        printing.rarity.state === "known" ? printing.rarity.value : null,
        printing.rarity.state,
        printing.rarity.state === "unknown" ? printing.rarity.reason : null,
        JSON.stringify(printing.games),
        ...(flagsSupported ? printingFlagValues(printing.flags) : []),
        printing.schemaVersion,
        printing.source.snapshotId,
      );
      deleteImages.run(printing.printingId);
      for (const image of printing.images) {
        insertImage.run(
          printing.printingId,
          image.faceIndex,
          image.status,
          image.smallUri.state === "known" ? image.smallUri.value : null,
          image.smallUri.state,
          image.smallUri.state === "unknown" ? image.smallUri.reason : null,
          image.normalUri.state === "known" ? image.normalUri.value : null,
          image.normalUri.state,
          image.normalUri.state === "unknown" ? image.normalUri.reason : null,
          printing.source.snapshotId,
        );
      }
      deleteTextFaces.run(printing.printingId);
      for (const face of printing.textFaces) {
        insertTextFace.run(
          printing.printingId,
          face.faceIndex,
          face.printedText.state === "known" ? face.printedText.value : null,
          face.printedText.state,
          face.printedText.state === "unknown" ? face.printedText.reason : null,
          face.flavorText.state === "known" ? face.flavorText.value : null,
          face.flavorText.state,
          face.flavorText.state === "unknown" ? face.flavorText.reason : null,
          printing.source.snapshotId,
        );
      }
      deletePrices.run(printing.printingId);
      deletePrintingAlias.run(printing.printingId);
      const printingSearchName = printedName ?? printing.name;
      if (flavorFactsSupported) {
        insertPrintingAlias.run(
          printing.printingId,
          "printed",
          -1,
          printingSearchName,
          normalizeCatalogName(printingSearchName),
          printing.language,
          printing.source.snapshotId,
        );
      } else {
        insertPrintingAlias.run(
          printing.printingId,
          printingSearchName,
          normalizeCatalogName(printingSearchName),
          printing.language,
          printing.source.snapshotId,
        );
      }
      for (const alias of flavorAliases) {
        if (!flavorFactsSupported) break;
        const normalizedName = normalizeCatalogName(alias.name);
        // A flavor name equal to the printed name already has its alias row and
        // must not collide with the printing/kind/face primary key.
        if (normalizedName === normalizeCatalogName(printingSearchName)) continue;
        insertPrintingAlias.run(
          printing.printingId,
          "flavor",
          alias.faceIndex,
          alias.name,
          normalizedName,
          printing.language,
          printing.source.snapshotId,
        );
      }
      deleteRelations.run(printing.printingId);
      for (const part of relatedParts) {
        insertRelation.run(
          printing.printingId,
          part.relatedScryfallId,
          part.component,
          part.name,
          normalizeCatalogName(part.name),
          part.typeLine ?? null,
          part.uri ?? null,
          printing.source.snapshotId,
        );
      }
      deleteFinishes.run(printing.printingId);
      for (const finish of printing.finishes) insertFinish.run(printing.printingId, finish);
      for (const observation of printing.prices) {
        insertPrice.run(
          observation.printingId,
          observation.finish,
          observation.currency,
          observation.price.state === "known" ? observation.price.value.amount : null,
          observation.price.state,
          observation.price.state === "unknown" ? observation.price.reason : null,
          observation.provider,
          observation.basis,
          observation.observedAt,
          printing.source.snapshotId,
        );
      }
    }
  });
}

function finalizeCommanderCatalogFacts(connection: DatabaseConnection, snapshotId: string): void {
  const oracleCards = (
    connection.sqlite.prepare("SELECT count(*) AS count FROM oracle_cards").get() as {
      count: number;
    }
  ).count;
  const commanderLegalityFacts = (
    connection.sqlite
      .prepare(`
        SELECT count(*) AS count
        FROM commander_catalog_facts
        WHERE source_snapshot_id = ?
      `)
      .get(snapshotId) as { count: number }
  ).count;
  if (commanderLegalityFacts !== oracleCards) {
    throw new Error(
      `Commander catalog projection coverage is incomplete: ${commanderLegalityFacts} facts for ${oracleCards} Oracle identities.`,
    );
  }
  connection.sqlite
    .prepare(`
      UPDATE commander_catalog_fact_snapshots
      SET fact_count = ?
      WHERE source_snapshot_id = ?
    `)
    .run(commanderLegalityFacts, snapshotId);
}

function resolveRelatedParts(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    UPDATE card_relations
    SET related_printing_id = related_scryfall_id,
        resolution_state = 'resolved',
        resolution_reason = NULL
    WHERE EXISTS (
      SELECT 1 FROM printings
      WHERE printings.printing_id = card_relations.related_scryfall_id
    );
  `);
}

function catalogCounts(connection: DatabaseConnection) {
  const count = (table: string) =>
    (connection.sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count;
  const unresolvedOraclePrintings = (
    connection.sqlite.prepare("SELECT count(*) AS count FROM printings WHERE oracle_id_state = 'unknown'").get() as {
      count: number;
    }
  ).count;
  const unresolvedRelatedParts = (
    connection.sqlite
      .prepare("SELECT count(*) AS count FROM card_relations WHERE resolution_state = 'unresolved'")
      .get() as { count: number }
  ).count;
  return {
    oracleCards: count("oracle_cards"),
    printings: count("printings"),
    unresolvedOraclePrintings,
    priceObservations: count("price_observations"),
    printingImages: count("printing_images"),
    printingTextFaces: count("printing_face_facts"),
    commanderLegalityFacts: count("commander_catalog_facts"),
    relatedParts: count("card_relations"),
    unresolvedRelatedParts,
  };
}

async function assertDatabasePathAbsent(path: string): Promise<void> {
  try {
    await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Refusing to overwrite existing staging database: ${path}`);
}

async function removeDatabaseFiles(path: string): Promise<void> {
  await Promise.all([
    rm(path, { force: true }),
    rm(`${path}-wal`, { force: true }),
    rm(`${path}-shm`, { force: true }),
  ]);
}

// Internal reuse by the isolated Slice 5E experiment; not exported from the package API.
// Production staging keeps its existing all-or-cleanup lifecycle.
export const experimentalStagingPrimitives = {
  insertStagingSnapshot,
  createBatchWriter,
  resolveRelatedParts,
  finalizeCommanderCatalogFacts,
  catalogCounts,
};

/** Known value or NULL (unknown) per flag; booleans store as 0/1, lists as JSON text. */
function printingFlagValues(flags: Printing["flags"]): Array<string | number | null> {
  const known = <T>(flag: { state: string; value?: T } | undefined): T | null =>
    flag?.state === "known" ? (flag.value ?? null) : null;
  const bool = (flag: { state: string; value?: boolean } | undefined) => {
    const value = known(flag);
    return value === null ? null : value ? 1 : 0;
  };
  const list = (flag: { state: string; value?: string[] } | undefined) => {
    const value = known(flag);
    return value === null ? null : JSON.stringify(value);
  };
  return [
    bool(flags?.promo),
    list(flags?.promoTypes),
    bool(flags?.fullArt),
    known(flags?.borderColor),
    list(flags?.frameEffects),
    known(flags?.setType),
    bool(flags?.variation),
  ];
}
