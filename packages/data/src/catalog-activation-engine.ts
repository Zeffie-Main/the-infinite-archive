import { performance } from "node:perf_hooks";
import { assertDatabaseIntegrity } from "./backup.js";
import { assertCommanderCatalogFactSnapshot } from "./commander-catalog-store.js";
import {
  deltaActivationGroups,
  dropCatalogDelta,
  planCatalogDelta,
  type CatalogDeltaDecision,
} from "./catalog-delta.js";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from "./migrations.js";

export type CatalogActivationStep =
  | "staged-preflight"
  | "staged-counts-manifest"
  | "delta-diff"
  | "snapshot-head"
  | "oracle-faces-aliases"
  | "printings-finishes"
  | "images"
  | "text"
  | "aliases"
  | "relations"
  | "prices"
  | "commander-facts"
  | "main-database-integrity-check"
  | "main-foreign-key-check"
  | "commit"
  | "checkpoint-cleanup";

export interface CatalogActivationTiming {
  step: CatalogActivationStep;
  durationMs: number;
  rowsAffected?: number;
}

export interface CatalogActivationMaintenance {
  checkpoint: "completed" | "busy" | "failed" | "not-run";
  detail?: string;
}

export interface CatalogActivationOptions {
  signal?: AbortSignal;
  monotonicNow?: () => number;
  onTiming?: (timing: CatalogActivationTiming) => void;
  /** Explicit offline benchmark/diagnostic mode; production uses targeted checks. */
  validationMode?: "targeted" | "full";
  /** Deterministic maintenance seam for offline checkpoint contention/failure tests. */
  checkpoint?: (connection: DatabaseConnection) => CatalogActivationMaintenance;
  /**
   * Apply only new and changed printings onto the active catalog when the diff is small and unambiguous (#790).
   * `false` forces the full path. `maxChangedFraction` defaults to 5% of staged rows.
   */
  delta?: false | { maxChangedFraction?: number };
}

export interface CatalogActivationReport {
  snapshotId: string;
  contentSha256: string;
  oracleCards: number;
  printings: number;
  priceObservations: number;
  printingImages: number;
  printingTextFaces: number;
  commanderLegalityFacts: number;
  relatedParts: number;
  unresolvedRelatedParts: number;
  reusedActiveSnapshot: boolean;
  timings: CatalogActivationTiming[];
  maintenance: CatalogActivationMaintenance;
  /** Which path built this activation; absent when the staged snapshot was already active. */
  delta?: CatalogDeltaDecision;
}

interface StagedSnapshot {
  id: string;
  provider: string;
  feed: string;
  provider_updated_at: string | null;
  provider_updated_state: string;
  provider_updated_reason: string | null;
  retrieved_at: string;
  content_sha256: string;
  source_schema: string;
  status: string;
}

interface ActivationCounts {
  oracleCards: number;
  cardFaces: number;
  oracleAliases: number;
  printings: number;
  printingFinishes: number;
  priceObservations: number;
  printingImages: number;
  printingTextFaces: number;
  printingAliases: number;
  commanderLegalityFacts: number;
  relatedParts: number;
  unresolvedRelatedParts: number;
}

export function activateStagedCatalog(
  main: DatabaseConnection,
  stagingDatabasePath: string,
  options: CatalogActivationOptions = {},
): CatalogActivationReport {
  const now = options.monotonicNow ?? performance.now.bind(performance);
  const timings: CatalogActivationTiming[] = [];
  const measure = <T>(step: CatalogActivationStep, operation: () => T): T => {
    const startedAt = now();
    const beforeChanges = totalChanges(main);
    const value = operation();
    const rowsAffected = totalChanges(main) - beforeChanges;
    timings.push({ step, durationMs: Math.max(0, now() - startedAt), ...(rowsAffected > 0 ? { rowsAffected } : {}) });
    return value;
  };

  options.signal?.throwIfAborted();
  if (getSchemaVersion(main) !== CURRENT_SCHEMA_VERSION) {
    throw new Error("Main database must be migrated before catalog activation.");
  }

  const staging = openDatabase(stagingDatabasePath, { readonly: true, fileMustExist: true });
  let snapshot: StagedSnapshot;
  let counts: ActivationCounts;
  try {
    measure("staged-preflight", () => {
      if (getSchemaVersion(staging) !== CURRENT_SCHEMA_VERSION) {
        throw new Error("Staging database schema is incompatible.");
      }
      assertDatabaseIntegrity(staging.sqlite);
    });
    ({ snapshot, counts } = measure("staged-counts-manifest", () => {
      const snapshots = staging.sqlite.prepare("SELECT * FROM source_snapshots").all() as StagedSnapshot[];
      if (snapshots.length !== 1 || snapshots[0]?.status !== "staging") {
        throw new Error("Staging database must contain exactly one staging snapshot.");
      }
      const stagedSnapshot = snapshots[0];
      const stagedCounts = readCounts(staging);
      if (stagedCounts.oracleCards === 0 || stagedCounts.printings === 0) {
        throw new Error("Staging catalog is empty.");
      }
      assertCommanderCatalogFactSnapshot(staging, stagedSnapshot.id, stagedCounts.oracleCards);
      return { snapshot: stagedSnapshot, counts: stagedCounts };
    }));
  } finally {
    staging.close();
  }

  const active = main.sqlite
    .prepare(`
    SELECT snapshots.id FROM source_snapshots snapshots
    JOIN commander_catalog_fact_snapshots manifest ON manifest.source_snapshot_id=snapshots.id
    WHERE snapshots.provider=? AND snapshots.feed=? AND snapshots.content_sha256=?
      AND snapshots.source_schema=? AND snapshots.status='active'
      AND manifest.schema_version=1 AND manifest.fact_count=(
        SELECT count(*) FROM commander_catalog_facts facts
        WHERE facts.source_snapshot_id=snapshots.id)
  `)
    .get(snapshot.provider, snapshot.feed, snapshot.content_sha256, snapshot.source_schema) as
    | { id: string }
    | undefined;
  if (active) {
    publish(timings, options.onTiming);
    return makeReport(active.id, snapshot.content_sha256, counts, true, timings, { checkpoint: "not-run" });
  }

  options.signal?.throwIfAborted();
  main.sqlite.prepare("ATTACH DATABASE ? AS staged_catalog").run(stagingDatabasePath);
  let committed = false;
  let delta: CatalogDeltaDecision | undefined;
  let maintenance: CatalogActivationMaintenance = { checkpoint: "not-run" };
  try {
    main.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const deltaOptions = options.delta === false ? undefined : (options.delta ?? {});
      // Diff before the head moves; a first activation has nothing to diff and keeps the original step list.
      delta =
        deltaOptions && hasActiveHead(main, snapshot)
          ? measure("delta-diff", () => planCatalogDelta(main, snapshot, deltaOptions.maxChangedFraction))
          : undefined;
      checkAbort(options.signal);
      measure("snapshot-head", () => activateHead(main, snapshot));
      checkAbort(options.signal);
      const groups = activationGroups(main.sqlite);
      for (const [step, sql] of delta?.mode === "delta" ? deltaActivationGroups(groups, snapshot.id) : groups) {
        measure(step, () => main.sqlite.exec(sql));
        checkAbort(options.signal);
      }
      if (delta?.mode === "delta") dropCatalogDelta(main);
      measure("main-database-integrity-check", () => {
        if (options.validationMode === "full") assertDatabaseIntegrity(main.sqlite);
        else assertActivationCounts(main, snapshot, counts);
      });
      measure("main-foreign-key-check", () => {
        if (options.validationMode !== "full") assertActivationForeignKeys(main);
      });
      checkAbort(options.signal);
      measure("commit", () => main.sqlite.exec("COMMIT"));
      committed = true;
    } catch (error) {
      rollbackKeepingCause(main);
      throw error;
    }
  } finally {
    const cleanupStartedAt = now();
    try {
      main.sqlite.exec("DETACH DATABASE staged_catalog");
      if (committed) maintenance = (options.checkpoint ?? checkpointPassively)(main);
    } catch (error) {
      maintenance = { checkpoint: "failed", detail: errorText(error) };
      if (!committed) throw error;
    } finally {
      if (committed) timings.push({ step: "checkpoint-cleanup", durationMs: Math.max(0, now() - cleanupStartedAt) });
    }
  }

  publish(timings, options.onTiming);
  return makeReport(snapshot.id, snapshot.content_sha256, counts, false, timings, maintenance, delta);
}

/**
 * A full disk can fail ROLLBACK itself. Retry it once so the connection leaves the
 * transaction, and never let that second failure replace the original cause.
 */
function rollbackKeepingCause(main: DatabaseConnection): void {
  for (let attempt = 0; attempt < 2 && main.sqlite.inTransaction; attempt += 1) {
    try {
      main.sqlite.exec("ROLLBACK");
    } catch {
      // Keep the original error; the next attempt (or the caller) ends the transaction.
    }
  }
}

function activateHead(main: DatabaseConnection, snapshot: StagedSnapshot): void {
  main.sqlite
    .prepare("UPDATE source_snapshots SET status='superseded' WHERE provider=? AND feed=? AND status='active'")
    .run(snapshot.provider, snapshot.feed);
  main.sqlite
    .prepare(`INSERT INTO source_snapshots (
    id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason,
    retrieved_at, content_sha256, source_schema, status
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`)
    .run(
      snapshot.id,
      snapshot.provider,
      snapshot.feed,
      snapshot.provider_updated_at,
      snapshot.provider_updated_state,
      snapshot.provider_updated_reason,
      snapshot.retrieved_at,
      snapshot.content_sha256,
      snapshot.source_schema,
    );
}

const ACTIVATION_GROUPS: ReadonlyArray<[CatalogActivationStep, string]> = [
  [
    "oracle-faces-aliases",
    `
    INSERT INTO oracle_cards (oracle_id,name,layout,color_identity_json,mana_value,mana_value_state,mana_value_reason,schema_version,source_snapshot_id)
    SELECT oracle_id,name,layout,color_identity_json,mana_value,mana_value_state,mana_value_reason,schema_version,source_snapshot_id
    FROM staged_catalog.oracle_cards WHERE true ON CONFLICT (oracle_id) DO UPDATE SET
      name=excluded.name,layout=excluded.layout,color_identity_json=excluded.color_identity_json,
      mana_value=excluded.mana_value,mana_value_state=excluded.mana_value_state,
      mana_value_reason=excluded.mana_value_reason,schema_version=excluded.schema_version,
      source_snapshot_id=excluded.source_snapshot_id;
    DELETE FROM card_faces WHERE oracle_id IN (SELECT oracle_id FROM staged_catalog.oracle_cards);
    INSERT INTO card_faces SELECT * FROM staged_catalog.card_faces;
    DELETE FROM oracle_name_aliases WHERE oracle_id IN (SELECT oracle_id FROM staged_catalog.oracle_cards);
    INSERT INTO oracle_name_aliases SELECT * FROM staged_catalog.oracle_name_aliases;
  `,
  ],
  [
    "printings-finishes",
    `
    INSERT INTO printings (printing_id,oracle_id,oracle_id_state,oracle_id_reason,name,flavor_name,set_code,set_name,collector_number,language,released_at,released_at_state,released_at_reason,rarity,rarity_state,rarity_reason,games_json,promo,promo_types_json,full_art,border_color,frame_effects_json,set_type,variation,schema_version,source_snapshot_id)
    SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason,name,flavor_name,set_code,set_name,collector_number,language,released_at,released_at_state,released_at_reason,rarity,rarity_state,rarity_reason,games_json,promo,promo_types_json,full_art,border_color,frame_effects_json,set_type,variation,schema_version,source_snapshot_id
    FROM staged_catalog.printings WHERE true ON CONFLICT (printing_id) DO UPDATE SET
      oracle_id=excluded.oracle_id,oracle_id_state=excluded.oracle_id_state,oracle_id_reason=excluded.oracle_id_reason,
      name=excluded.name,flavor_name=excluded.flavor_name,set_code=excluded.set_code,set_name=excluded.set_name,collector_number=excluded.collector_number,
      language=excluded.language,released_at=excluded.released_at,released_at_state=excluded.released_at_state,
      released_at_reason=excluded.released_at_reason,rarity=excluded.rarity,rarity_state=excluded.rarity_state,
      rarity_reason=excluded.rarity_reason,games_json=excluded.games_json,promo=excluded.promo,promo_types_json=excluded.promo_types_json,
      full_art=excluded.full_art,border_color=excluded.border_color,frame_effects_json=excluded.frame_effects_json,
      set_type=excluded.set_type,variation=excluded.variation,schema_version=excluded.schema_version,
      source_snapshot_id=excluded.source_snapshot_id;
    DELETE FROM printing_finishes WHERE printing_id IN (SELECT printing_id FROM staged_catalog.printings)
      AND NOT EXISTS (SELECT 1 FROM staged_catalog.printing_finishes staged WHERE staged.printing_id=printing_finishes.printing_id AND staged.finish=printing_finishes.finish)
      AND NOT EXISTS (SELECT 1 FROM inventory_lots lot WHERE lot.printing_id=printing_finishes.printing_id AND lot.finish=printing_finishes.finish)
      AND NOT EXISTS (SELECT 1 FROM deck_entries entry WHERE entry.printing_id=printing_finishes.printing_id AND entry.finish=printing_finishes.finish);
    INSERT OR IGNORE INTO printing_finishes SELECT * FROM staged_catalog.printing_finishes;
  `,
  ],
  [
    "images",
    `
    INSERT INTO printing_images (printing_id,face_index,image_status,small_uri,small_uri_state,small_uri_reason,normal_uri,normal_uri_state,normal_uri_reason,source_snapshot_id)
    SELECT printing_id,face_index,image_status,small_uri,small_uri_state,small_uri_reason,normal_uri,normal_uri_state,normal_uri_reason,source_snapshot_id
    FROM staged_catalog.printing_images WHERE true ON CONFLICT (printing_id,face_index) DO UPDATE SET
      image_status=excluded.image_status,small_uri=excluded.small_uri,small_uri_state=excluded.small_uri_state,
      small_uri_reason=excluded.small_uri_reason,normal_uri=excluded.normal_uri,normal_uri_state=excluded.normal_uri_state,
      normal_uri_reason=excluded.normal_uri_reason,source_snapshot_id=excluded.source_snapshot_id;
    DELETE FROM printing_images WHERE printing_id IN (SELECT printing_id FROM staged_catalog.printings)
      AND NOT EXISTS (SELECT 1 FROM staged_catalog.printing_images staged WHERE staged.printing_id=printing_images.printing_id AND staged.face_index=printing_images.face_index)
      AND NOT EXISTS (SELECT 1 FROM deck_presentations presentation WHERE presentation.artwork_printing_id=printing_images.printing_id AND presentation.artwork_face_index=printing_images.face_index)
      __BINDER_PRESENTATION_ART_GUARD__;
  `,
  ],
  [
    "text",
    `
    DELETE FROM printing_face_facts WHERE printing_id IN (SELECT printing_id FROM staged_catalog.printings);
    INSERT INTO printing_face_facts SELECT * FROM staged_catalog.printing_face_facts;
  `,
  ],
  [
    "aliases",
    `
    DELETE FROM printing_name_aliases WHERE printing_id IN (SELECT printing_id FROM staged_catalog.printings);
    INSERT INTO printing_name_aliases SELECT * FROM staged_catalog.printing_name_aliases;
  `,
  ],
  [
    "relations",
    `
    DELETE FROM card_relations WHERE source_printing_id IN (SELECT printing_id FROM staged_catalog.printings);
    INSERT INTO card_relations SELECT * FROM staged_catalog.card_relations;
  `,
  ],
  // Prices and Commander facts complete the active snapshot, so they stay in this transaction: after COMMIT a
  // failure would leave the new head without them and the previous head unrestorable (#814).
  [
    "prices",
    `
    INSERT INTO price_observations (printing_id,finish,condition,currency,amount_text,amount_state,amount_reason,provider,basis,provider_item_id,purchase_uri,availability_state,available,availability_reason,observed_at,source_snapshot_id)
    SELECT printing_id,finish,condition,currency,amount_text,amount_state,amount_reason,provider,basis,provider_item_id,purchase_uri,availability_state,available,availability_reason,observed_at,source_snapshot_id
    FROM staged_catalog.price_observations;
  `,
  ],
  [
    "commander-facts",
    `
    INSERT INTO commander_catalog_fact_snapshots SELECT * FROM staged_catalog.commander_catalog_fact_snapshots;
    INSERT INTO commander_catalog_facts SELECT * FROM staged_catalog.commander_catalog_facts;
  `,
  ],
];

/**
 * A saved binder cover is original art exactly like a deck presentation: keep
 * its image identity through a refresh that dropped it from the staged catalog.
 */
function activationGroups(sqlite: DatabaseConnection["sqlite"]): ReadonlyArray<[CatalogActivationStep, string]> {
  const guard = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collection_presentations'")
    .get()
    ? `AND NOT EXISTS (SELECT 1 FROM named_collection_presentations presentation
        WHERE presentation.cover_printing_id=printing_images.printing_id AND presentation.cover_face_index=printing_images.face_index)`
    : "";
  return ACTIVATION_GROUPS.map(([step, sql]) => [step, sql.replace("__BINDER_PRESENTATION_ART_GUARD__", guard)]);
}

function assertActivationCounts(main: DatabaseConnection, snapshot: StagedSnapshot, counts: ActivationCounts): void {
  const snapshotId = snapshot.id;
  assertCount(
    main,
    `SELECT count(*) count FROM source_snapshots
    WHERE provider=? AND feed=? AND status='active' AND id=?`,
    1,
    "active source",
    snapshot.provider,
    snapshot.feed,
    snapshotId,
  );
  const sourced: ReadonlyArray<[string, number, string]> = [
    ["oracle_cards", counts.oracleCards, "Oracle cards"],
    ["oracle_name_aliases", counts.oracleAliases, "Oracle aliases"],
    ["printings", counts.printings, "printings"],
    ["printing_images", counts.printingImages, "printing images"],
    ["printing_face_facts", counts.printingTextFaces, "printing text faces"],
    ["printing_name_aliases", counts.printingAliases, "printing aliases"],
    ["card_relations", counts.relatedParts, "card relations"],
    ["price_observations", counts.priceObservations, "price observations"],
    ["commander_catalog_facts", counts.commanderLegalityFacts, "Commander facts"],
  ];
  for (const [table, expected, label] of sourced) {
    assertCount(main, `SELECT count(*) count FROM ${table} WHERE source_snapshot_id=?`, expected, label, snapshotId);
  }
  assertCount(
    main,
    `SELECT count(*) count FROM card_faces face
    JOIN staged_catalog.card_faces staged ON staged.oracle_id=face.oracle_id AND staged.face_index=face.face_index`,
    counts.cardFaces,
    "card faces",
  );
  assertCount(
    main,
    `SELECT count(*) count FROM printing_finishes finish
    JOIN staged_catalog.printing_finishes staged ON staged.printing_id=finish.printing_id AND staged.finish=finish.finish`,
    counts.printingFinishes,
    "printing finishes",
  );
  const antiJoins: ReadonlyArray<[string, string]> = [
    [
      `SELECT count(*) count FROM oracle_name_aliases child LEFT JOIN oracle_cards parent ON parent.oracle_id=child.oracle_id
      WHERE child.source_snapshot_id=? AND parent.oracle_id IS NULL`,
      "Oracle aliases without Oracle cards",
    ],
    [
      `SELECT count(*) count FROM printings child LEFT JOIN oracle_cards parent ON parent.oracle_id=child.oracle_id
      WHERE child.source_snapshot_id=? AND child.oracle_id IS NOT NULL AND parent.oracle_id IS NULL`,
      "printings without Oracle cards",
    ],
    [
      `SELECT count(*) count FROM printing_images child LEFT JOIN printings parent ON parent.printing_id=child.printing_id
      WHERE child.source_snapshot_id=? AND parent.printing_id IS NULL`,
      "images without printings",
    ],
    [
      `SELECT count(*) count FROM printing_face_facts child LEFT JOIN printings parent ON parent.printing_id=child.printing_id
      WHERE child.source_snapshot_id=? AND parent.printing_id IS NULL`,
      "text faces without printings",
    ],
    [
      `SELECT count(*) count FROM printing_name_aliases child LEFT JOIN printings parent ON parent.printing_id=child.printing_id
      WHERE child.source_snapshot_id=? AND parent.printing_id IS NULL`,
      "printing aliases without printings",
    ],
    [
      `SELECT count(*) count FROM card_relations child LEFT JOIN printings parent ON parent.printing_id=child.source_printing_id
      WHERE child.source_snapshot_id=? AND parent.printing_id IS NULL`,
      "relations without source printings",
    ],
    [
      `SELECT count(*) count FROM price_observations child LEFT JOIN printing_finishes parent
        ON parent.printing_id=child.printing_id AND parent.finish=child.finish
      WHERE child.source_snapshot_id=? AND parent.printing_id IS NULL`,
      "prices without printing finishes",
    ],
    [
      `SELECT count(*) count FROM commander_catalog_facts child LEFT JOIN oracle_cards parent ON parent.oracle_id=child.oracle_id
      WHERE child.source_snapshot_id=? AND parent.oracle_id IS NULL`,
      "Commander facts without Oracle cards",
    ],
  ];
  for (const [sql, label] of antiJoins) assertCount(main, sql, 0, label, snapshotId);
  assertCommanderCatalogFactSnapshot(main, snapshotId, counts.oracleCards);
}

function assertActivationForeignKeys(main: DatabaseConnection): void {
  const tables = [
    "source_snapshots",
    "oracle_cards",
    "card_faces",
    "oracle_name_aliases",
    "printings",
    "printing_finishes",
    "printing_images",
    "printing_face_facts",
    "printing_name_aliases",
    "card_relations",
    "price_observations",
    "commander_catalog_fact_snapshots",
    "commander_catalog_facts",
    "inventory_lots",
    "deck_entries",
    "deck_presentations",
  ];
  for (const table of tables) {
    const violations = main.sqlite.prepare(`PRAGMA foreign_key_check('${table}')`).all();
    if (violations.length > 0) {
      throw new Error(`SQLite foreign-key check found ${violations.length} violation(s) in ${table}.`);
    }
  }
}

function assertCount(
  connection: DatabaseConnection,
  sql: string,
  expected: number,
  label: string,
  ...parameters: unknown[]
): void {
  const actual = (connection.sqlite.prepare(sql).get(...parameters) as { count: number }).count;
  if (actual !== expected) {
    throw new Error(`Catalog activation ${label} count was ${actual}; expected ${expected}.`);
  }
}

function readCounts(connection: DatabaseConnection): ActivationCounts {
  return {
    oracleCards: countRows(connection, "oracle_cards"),
    cardFaces: countRows(connection, "card_faces"),
    oracleAliases: countRows(connection, "oracle_name_aliases"),
    printings: countRows(connection, "printings"),
    printingFinishes: countRows(connection, "printing_finishes"),
    priceObservations: countRows(connection, "price_observations"),
    printingImages: countRows(connection, "printing_images"),
    printingTextFaces: countRows(connection, "printing_face_facts"),
    printingAliases: countRows(connection, "printing_name_aliases"),
    commanderLegalityFacts: countRows(connection, "commander_catalog_facts"),
    relatedParts: countRows(connection, "card_relations"),
    unresolvedRelatedParts: countWhere(connection, "card_relations", "resolution_state='unresolved'"),
  };
}

function makeReport(
  snapshotId: string,
  contentSha256: string,
  counts: ActivationCounts,
  reusedActiveSnapshot: boolean,
  timings: CatalogActivationTiming[],
  maintenance: CatalogActivationMaintenance,
  delta?: CatalogDeltaDecision,
): CatalogActivationReport {
  return {
    snapshotId,
    contentSha256,
    oracleCards: counts.oracleCards,
    printings: counts.printings,
    priceObservations: counts.priceObservations,
    printingImages: counts.printingImages,
    printingTextFaces: counts.printingTextFaces,
    commanderLegalityFacts: counts.commanderLegalityFacts,
    relatedParts: counts.relatedParts,
    unresolvedRelatedParts: counts.unresolvedRelatedParts,
    reusedActiveSnapshot,
    timings: [...timings],
    maintenance,
    ...(delta ? { delta } : {}),
  };
}

function hasActiveHead(main: DatabaseConnection, snapshot: StagedSnapshot): boolean {
  return Boolean(
    main.sqlite
      .prepare("SELECT 1 FROM source_snapshots WHERE provider=? AND feed=? AND status='active'")
      .get(snapshot.provider, snapshot.feed),
  );
}

function checkpointPassively(main: DatabaseConnection): CatalogActivationMaintenance {
  try {
    const row = (
      main.sqlite.pragma("wal_checkpoint(PASSIVE)") as Array<{
        busy?: number;
        log?: number;
        checkpointed?: number;
      }>
    )[0];
    return (row?.busy ?? 0) > 0
      ? { checkpoint: "busy", detail: JSON.stringify(row) }
      : { checkpoint: "completed", ...(row ? { detail: JSON.stringify(row) } : {}) };
  } catch (error) {
    return { checkpoint: "failed", detail: errorText(error) };
  }
}

function publish(timings: CatalogActivationTiming[], callback: CatalogActivationOptions["onTiming"]): void {
  if (callback) for (const timing of timings) callback(timing);
}

function checkAbort(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function totalChanges(connection: DatabaseConnection): number {
  return (connection.sqlite.prepare("SELECT total_changes() count").get() as { count: number }).count;
}
function countRows(connection: DatabaseConnection, table: string): number {
  return (connection.sqlite.prepare(`SELECT count(*) count FROM ${table}`).get() as { count: number }).count;
}
function countWhere(connection: DatabaseConnection, table: string, predicate: string): number {
  return (
    connection.sqlite.prepare(`SELECT count(*) count FROM ${table} WHERE ${predicate}`).get() as { count: number }
  ).count;
}
