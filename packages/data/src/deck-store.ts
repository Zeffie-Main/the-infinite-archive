import {
  DECK_TITLE_MAX_LENGTH,
  canonicalizeDeckDocument,
  commanderDeckValidationResponseSchema,
  type CommanderDeckValidationResponse,
  type CommanderDeckValidationState,
  type DeckArtOption,
  type DeckArtworkRef,
  type DeckDocument,
  type DeckEntry,
  type DeckVersion,
  deckDocumentSchema,
  deckPreferenceSnapshotSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { cardVersionFacts } from "./card-version.js";
import { isCatalogReadView } from "./catalog-read-view.js";
import { hasNoFormatDeckCheck, hasOpenDeckFormats } from "./catalog-reference-control.js";
import { catalogForUserWrite, isCatalogUserWrite } from "./catalog-user-write-context.js";
import type { DatabaseConnection } from "./database.js";
import { DeckConflictError } from "./deck-conflict-error.js";
import { hasDeckVersionChecksTable } from "./deck-version-checks-schema.js";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from "./migrations.js";
import { deleteRegisteredDeckCollection } from "./registered-deck-collection-deletion.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";

interface StoredDeckVersionRow {
  deck_id: string;
  deck_created_at: string;
  id: string;
  revision: number;
  previous_version_id: string | null;
  created_at: string;
  title: string;
  format: string;
  notes: string;
  preferences_json: string;
  tokens_json: string;
}

interface StoredDeckEntryRow {
  version_id: string;
  entry_id: string;
  board: string;
  quantity: number;
  name: string;
  identity_state: string;
  oracle_id: string | null;
  unresolved_id: string | null;
  unknown_reason: string | null;
  unknown_detail: string | null;
  printing_state: string;
  printing_id: string | null;
  finish_state: string | null;
  finish: string | null;
}

export interface DeckVersionSummary {
  versionId: DeckVersion["versionId"];
  revision: number;
  previousVersionId: DeckVersion["previousVersionId"];
  createdAt: string;
  title: string;
  active: boolean;
}

export interface DeckSummary {
  deckId: DeckDocument["deckId"];
  createdAt: string;
  updatedAt: string;
  versionId: DeckVersion["versionId"];
  revision: number;
  title: string;
  entryCount: number;
  format: DeckDocument["version"]["format"];
  playableQuantity: number;
  commanderColors: Array<"W" | "U" | "B" | "R" | "G">;
  commanderColorState: "known" | "partial" | "unknown" | "none";
  artwork: DeckArtworkRef | null;
  /** Type line of the artwork's face; null when unknown. */
  artworkTypeLine: string | null;
  /** Registered at the current physical allocation head; false when the ledger cannot be read. */
  registered: boolean;
  validation: { versionId: DeckVersion["versionId"]; state: CommanderDeckValidationState } | null;
}

/** The front-face type line is a known face fact; a missing or unknown fact stays null. */
export function knownTypeLine(factsJson: string | null): string | null {
  if (!factsJson) return null;
  try {
    const typeLine = (JSON.parse(factsJson) as { typeLine?: { state?: string; value?: unknown } }).typeLine;
    return typeLine?.state === "known" && typeof typeLine.value === "string" ? typeLine.value : null;
  } catch {
    return null;
  }
}

/** Type line of each requested printing face via keyed catalog lookups; missing faces stay null. */
export function printingFaceTypeLines(
  connection: DatabaseConnection,
  faces: ReadonlyArray<{ printingId: string; faceIndex: number }>,
): Map<string, string | null> {
  const typeLines = new Map<string, string | null>();
  const unique = new Map(faces.map((face) => [`${face.printingId}:${face.faceIndex}`, face] as const));
  if (unique.size === 0) return typeLines;
  const printingIds = [...new Set([...unique.values()].map((face) => face.printingId))];
  const oracleByPrinting = new Map<string, string>();
  for (const row of connection.sqlite
    .prepare("SELECT printing_id, oracle_id FROM printings WHERE printing_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(printingIds)) as Array<{ printing_id: string; oracle_id: string | null }>)
    if (row.oracle_id) oracleByPrinting.set(row.printing_id, row.oracle_id);
  const oracleIds = [...new Set(oracleByPrinting.values())];
  const typeLineByFace = new Map<string, string | null>();
  if (oracleIds.length > 0)
    for (const row of connection.sqlite
      .prepare(
        "SELECT oracle_id, face_index, facts_json FROM card_faces WHERE oracle_id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(oracleIds)) as Array<{ oracle_id: string; face_index: number; facts_json: string | null }>)
      typeLineByFace.set(`${row.oracle_id}:${row.face_index}`, knownTypeLine(row.facts_json));
  for (const [key, face] of unique) {
    const oracleId = oracleByPrinting.get(face.printingId);
    typeLines.set(key, (oracleId && typeLineByFace.get(`${oracleId}:${Math.max(face.faceIndex, 0)}`)) ?? null);
  }
  return typeLines;
}

function assertCurrentSchema(connection: DatabaseConnection): void {
  if (isCatalogUserWrite(connection)) return;
  const version = getSchemaVersion(connection);
  // Schema 16 only adds independent facts; schema-15 deck history remains compatible.
  if (version < 15 || version > CURRENT_SCHEMA_VERSION) {
    throw new Error(`Deck storage requires schema version ${CURRENT_SCHEMA_VERSION}; found ${version}.`);
  }
}

/** A selected store whose deck_versions CHECK does not allow the format refuses it before writing. */
export class DeckFormatUnsupportedError extends Error {
  readonly code = "deck-format-upgrade-required";
  constructor() {
    super("This store does not support decks in this format yet; upgrade the store before saving one.");
    this.name = "DeckFormatUnsupportedError";
  }
}

function assertDeckFormatWritable(connection: DatabaseConnection, format: string): void {
  if (format === "commander-paper-multiplayer") return;
  const allowed = format === "no-format" ? hasNoFormatDeckCheck : hasOpenDeckFormats;
  if (!allowed(connection.sqlite)) throw new DeckFormatUnsupportedError();
}

function assertDeckReadSchema(connection: DatabaseConnection): void {
  // Verified split readers have independently checked user and catalog schema
  // versions before exposing this readonly projection. Writers stay on the
  // legacy schema guard until the writer slice is ported.
  if (!isCatalogReadView(connection)) assertCurrentSchema(connection);
}

function commanderShape(entries: DeckEntry[]): Array<{ entryId: string; quantity: number }> {
  return entries
    .filter((entry) => entry.board === "commander")
    .map((entry) => ({ entryId: entry.entryId, quantity: entry.quantity }))
    .sort((left, right) => left.entryId.localeCompare(right.entryId));
}

function validateCatalogReferences(
  connection: DatabaseConnection,
  entries: DeckEntry[],
  existingCommanderShape?: Array<{ entryId: string; quantity: number }>,
): void {
  const commanders = entries.filter((entry) => entry.board === "commander");
  const commanderStateIsUnchanged =
    existingCommanderShape !== undefined &&
    JSON.stringify(commanderShape(entries)) === JSON.stringify(existingCommanderShape);
  // Several Commanders are allowed while a deck is undecided; validation reports an unpaired second one.
  if (commanders.some((entry) => entry.quantity !== 1) && !commanderStateIsUnchanged) {
    throw new Error("A Commander must be a single copy.");
  }
  const oracleExists = catalogForUserWrite(connection).sqlite.prepare("SELECT 1 FROM oracle_cards WHERE oracle_id = ?");
  const printingMatches = catalogForUserWrite(connection).sqlite.prepare(
    "SELECT 1 FROM printings WHERE printing_id = ? AND oracle_id = ?",
  );
  const finishExists = catalogForUserWrite(connection).sqlite.prepare(
    "SELECT 1 FROM printing_finishes WHERE printing_id = ? AND finish = ?",
  );

  for (const entry of entries) {
    if (entry.identity.state === "unknown") continue;
    if (!oracleExists.get(entry.identity.oracleId)) {
      throw new Error(`Deck entry ${entry.entryId} references an unknown Oracle identity.`);
    }
    if (entry.printing.state === "printing") {
      if (!printingMatches.get(entry.printing.printingId, entry.identity.oracleId)) {
        throw new Error(`Deck entry ${entry.entryId} printing does not match its Oracle identity.`);
      }
      if (
        entry.printing.finish.state === "exact" &&
        !finishExists.get(entry.printing.printingId, entry.printing.finish.value)
      ) {
        throw new Error(`Deck entry ${entry.entryId} finish is not available for its printing.`);
      }
    }
  }
}

function insertVersion(connection: DatabaseConnection, document: DeckDocument): void {
  const version = document.version;
  const storesTokens = Boolean(
    connection.sqlite.prepare("SELECT 1 FROM pragma_table_info('deck_versions') WHERE name = 'tokens_json'").get(),
  );
  if (!storesTokens && version.tokens.length > 0) {
    throw new Error("Deck tokens require schema 25; migrate the store before saving tokens.");
  }
  if (storesTokens) {
    connection.sqlite
      .prepare(`
        INSERT INTO deck_versions (
          id, deck_id, revision, previous_version_id, created_at, title, format, notes,
          preferences_json, tokens_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        version.versionId,
        document.deckId,
        version.revision,
        version.previousVersionId,
        version.createdAt,
        version.title,
        version.format,
        version.notes,
        JSON.stringify(version.preferences),
        JSON.stringify(version.tokens),
      );
  } else {
    connection.sqlite
      .prepare(`
        INSERT INTO deck_versions (
          id, deck_id, revision, previous_version_id, created_at, title, format, notes,
          preferences_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        version.versionId,
        document.deckId,
        version.revision,
        version.previousVersionId,
        version.createdAt,
        version.title,
        version.format,
        version.notes,
        JSON.stringify(version.preferences),
      );
  }

  const insertEntry = connection.sqlite.prepare(`
    INSERT INTO deck_entries (
      version_id, entry_id, board, quantity, name, identity_state, oracle_id,
      unresolved_id, unknown_reason, unknown_detail, printing_state, printing_id,
      finish_state, finish
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const entry of version.entries) {
    const oracleId = entry.identity.state === "known" ? entry.identity.oracleId : null;
    const unresolvedId = entry.identity.state === "unknown" ? entry.identity.unresolvedId : null;
    const unknownReason = entry.identity.state === "unknown" ? entry.identity.reason : null;
    const unknownDetail = entry.identity.state === "unknown" ? (entry.identity.detail ?? null) : null;
    const printingId = entry.printing.state === "printing" ? entry.printing.printingId : null;
    const finishState = entry.printing.state === "printing" ? entry.printing.finish.state : null;
    const finish =
      entry.printing.state === "printing" && entry.printing.finish.state === "exact"
        ? entry.printing.finish.value
        : null;
    insertEntry.run(
      version.versionId,
      entry.entryId,
      entry.board,
      entry.quantity,
      entry.name,
      entry.identity.state,
      oracleId,
      unresolvedId,
      unknownReason,
      unknownDetail,
      entry.printing.state,
      printingId,
      finishState,
      finish,
    );
  }
}

/** The first face of a printing that has a known picture, if any. */
export function artworkFaceReader(connection: DatabaseConnection): (printingId: string) => number | undefined {
  const firstFace = catalogForUserWrite(connection).sqlite.prepare(`
    SELECT face_index
    FROM printing_images
    WHERE printing_id = ?
      AND normal_uri_state = 'known'
      AND normal_uri IS NOT NULL
    ORDER BY CASE WHEN face_index = -1 THEN 0 ELSE face_index + 1 END
    LIMIT 1
  `);
  return (printingId) => (firstFace.get(printingId) as { face_index: number } | undefined)?.face_index;
}

/**
 * Gives a deck with no explicit presentation choice a stable initial cover.
 * The first exact-locked entry with a sourced normal image wins; later deck
 * edits leave that choice alone until the user changes it or removes its
 * printing from the active version.
 */
function ensureDefaultDeckArtwork(connection: DatabaseConnection, document: DeckDocument): void {
  const alreadyChosen = connection.sqlite
    .prepare("SELECT 1 FROM deck_presentations WHERE deck_id = ?")
    .get(document.deckId);
  if (alreadyChosen) return;

  const firstFace = artworkFaceReader(connection);
  for (const entry of document.version.entries) {
    if (entry.printing.state !== "printing") continue;
    const faceIndex = firstFace(entry.printing.printingId);
    if (faceIndex === undefined) continue;
    connection.sqlite
      .prepare(`
      INSERT INTO deck_presentations (deck_id, artwork_printing_id, artwork_face_index)
      VALUES (?, ?, ?)
    `)
      .run(document.deckId, entry.printing.printingId, faceIndex);
    return;
  }
}

export function createDeck(connection: DatabaseConnection, input: DeckDocument): DeckDocument {
  assertCurrentSchema(connection);
  const document = canonicalizeDeckDocument(deckDocumentSchema.parse(input));
  assertDeckFormatWritable(connection, document.version.format);
  if (document.version.revision !== 1 || document.version.previousVersionId !== null) {
    throw new Error("A new deck must begin at revision 1 without a predecessor.");
  }

  const create = connection.sqlite.transaction(() => {
    validateCatalogReferences(connection, document.version.entries);
    connection.sqlite
      .prepare("INSERT INTO decks (id, created_at) VALUES (?, ?)")
      .run(document.deckId, document.createdAt);
    insertVersion(connection, document);
    connection.sqlite
      .prepare("INSERT INTO deck_heads (deck_id, active_version_id) VALUES (?, ?)")
      .run(document.deckId, document.version.versionId);
    ensureDefaultDeckArtwork(connection, document);
  });
  create.immediate();
  return document;
}

export function appendDeckVersion(
  connection: DatabaseConnection,
  input: DeckDocument,
  expectedActiveVersionId: DeckVersion["versionId"],
): DeckDocument {
  assertCurrentSchema(connection);
  const document = canonicalizeDeckDocument(deckDocumentSchema.parse(input));
  assertDeckFormatWritable(connection, document.version.format);
  // Some decks created before the single-copy Commander rule can already violate it.
  // Keep their existing Commander assignments stable during unrelated edits, while
  // still rejecting any edit that adds or changes an invalid Commander assignment.
  const previouslyActive = getActiveDeck(connection, document.deckId);
  const existingCommanderShape = previouslyActive ? commanderShape(previouslyActive.version.entries) : undefined;
  const append = connection.sqlite.transaction(() => {
    const current = connection.sqlite
      .prepare(`
        SELECT d.created_at, h.active_version_id, v.revision
        FROM decks d
        JOIN deck_heads h ON h.deck_id = d.id
        JOIN deck_versions v ON v.id = h.active_version_id AND v.deck_id = d.id
        WHERE d.id = ?
      `)
      .get(document.deckId) as
      | {
          created_at: string;
          active_version_id: string;
          revision: number;
        }
      | undefined;
    if (!current) throw new Error("Deck does not exist or has no active version.");
    if (current.active_version_id !== expectedActiveVersionId) {
      throw new DeckConflictError("Deck changed after it was read; refresh before applying a new version.");
    }
    if (document.createdAt !== current.created_at) {
      throw new Error("A deck version cannot change the stable deck creation time.");
    }
    if (document.version.previousVersionId !== current.active_version_id) {
      throw new Error("The new deck version must name the active version as its predecessor.");
    }
    if (document.version.revision !== current.revision + 1) {
      throw new Error("The new deck revision must increase monotonically by one.");
    }

    validateCatalogReferences(connection, document.version.entries, existingCommanderShape);
    insertVersion(connection, document);
    const result = connection.sqlite
      .prepare(`
        UPDATE deck_heads SET active_version_id = ?
        WHERE deck_id = ? AND active_version_id = ?
      `)
      .run(document.version.versionId, document.deckId, expectedActiveVersionId);
    if (result.changes !== 1) {
      throw new DeckConflictError("Deck changed while applying the new version.");
    }
    // Presentation artwork must remain an exact printing from the active deck.
    // A construction revision can remove the previously selected printing, so
    // clear that now-invalid reference and choose the first remaining sourced
    // exact printing as the new default in the same transaction.
    connection.sqlite
      .prepare(`
      DELETE FROM deck_presentations
      WHERE deck_id = ?
        AND NOT EXISTS (
          SELECT 1
          FROM deck_entries
          WHERE version_id = ?
            AND printing_state = 'printing'
            AND printing_id = deck_presentations.artwork_printing_id
        )
    `)
      .run(document.deckId, document.version.versionId);
    ensureDefaultDeckArtwork(connection, document);
  });
  append.immediate();
  return document;
}

export class DeckPhysicalHistoryError extends Error {
  constructor(
    readonly code: "active-registration" | "retained-physical-history",
    copyOwned = false,
  ) {
    super(
      code === "active-registration"
        ? copyOwned
          ? "This deck is in your collection. You need to disassemble it first."
          : "Deck has an active physical registration; use reviewed disassembly to release its copies. Physical history must remain retained."
        : "Deck has retained physical history and cannot be permanently deleted. Disassembly preserves that history and its original references.",
    );
    this.name = "DeckPhysicalHistoryError";
  }
}

/**
 * Permanently deletes a deck with no physical history. A deck that is not
 * currently registered but still owns retained physical history is retired
 * instead: its head and presentation rows are removed so list/read paths stop
 * exposing it, while the deck, versions, entries and immutable allocation
 * ledger stay intact. An actively registered deck is always refused.
 */
export function deleteDeck(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
  expectedActiveVersionId: DeckVersion["versionId"],
): boolean {
  assertCurrentSchema(connection);
  const remove = connection.sqlite.transaction(() => {
    const active = connection.sqlite
      .prepare(`
      SELECT h.active_version_id
      FROM decks d
      JOIN deck_heads h ON h.deck_id = d.id
      WHERE d.id = ?
    `)
      .get(deckId) as { active_version_id: string } | undefined;
    if (!active) return false;
    if (active.active_version_id !== expectedActiveVersionId) {
      throw new DeckConflictError("Deck changed after it was read; refresh before deleting it.");
    }

    // A registered deck owns its copies in a stable collection; refuse before any
    // write so a disassemble, not a raw foreign-key failure, is the way out.
    if (
      hasRegisteredDeckFacet(connection.sqlite) &&
      connection.sqlite.prepare("SELECT 1 FROM registered_decks WHERE deck_id = ?").get(deckId)
    )
      throw new DeckPhysicalHistoryError("active-registration", true);

    connection.sqlite.prepare("UPDATE decks SET deleting = 1 WHERE id = ?").run(deckId);
    connection.sqlite.prepare("DELETE FROM deck_heads WHERE deck_id = ?").run(deckId);
    connection.sqlite
      .prepare(`
      DELETE FROM deck_entries
      WHERE version_id IN (SELECT id FROM deck_versions WHERE deck_id = ?)
    `)
      .run(deckId);
    const versions = connection.sqlite
      .prepare(`
      SELECT id FROM deck_versions WHERE deck_id = ? ORDER BY revision DESC
    `)
      .all(deckId) as Array<{ id: string }>;
    const deleteVersion = connection.sqlite.prepare("DELETE FROM deck_versions WHERE id = ?");
    for (const version of versions) deleteVersion.run(version.id);
    const result = connection.sqlite.prepare("DELETE FROM decks WHERE id = ? AND deleting = 1").run(deckId);
    if (result.changes !== 1) throw new Error("Deck could not be permanently removed.");
    // The deck row is gone; remove its empty internal collection in this same
    // transaction so a non-empty collection rolls the whole delete back.
    if (hasRegisteredDeckFacet(connection.sqlite)) deleteRegisteredDeckCollection(connection, deckId);
    return true;
  });
  return remove.immediate();
}

export interface DeckPresentationSave {
  deckId: DeckDocument["deckId"];
  expectedActiveVersionId: DeckVersion["versionId"];
  /** The trimmed, non-empty desired title. */
  title: string;
  /** Exact persisted artwork, or null to clear the presentation record. */
  artwork: DeckArtworkRef | null;
  /** Caller-generated version ID, used only when the title changes. */
  versionId: DeckVersion["versionId"];
  /** Caller-generated version timestamp, used only when the title changes. */
  versionCreatedAt: string;
}

export interface DeckPresentationResult {
  document: DeckDocument;
  artwork: DeckArtworkRef | null;
}

function validateArtworkReference(
  connection: DatabaseConnection,
  document: DeckDocument,
  artwork: DeckArtworkRef,
): void {
  const lockedInVersion = document.version.entries.some(
    (entry) => entry.printing.state === "printing" && entry.printing.printingId === artwork.printingId,
  );
  if (!lockedInVersion) {
    throw new Error("Artwork printing is not present in this deck version.");
  }
  const face = catalogForUserWrite(connection)
    .sqlite.prepare(`
    SELECT 1
    FROM printing_images
    WHERE printing_id = ? AND face_index = ?
      AND normal_uri_state = 'known' AND normal_uri IS NOT NULL
  `)
    .get(artwork.printingId, artwork.faceIndex);
  if (!face) {
    throw new Error("Artwork face is not available for this printing.");
  }
}

/**
 * Persists deck presentation metadata (name + exact artwork) atomically. Rename
 * appends one immutable revision only when the trimmed title changed; artwork is
 * presentation metadata stored outside version history. A stale expected head,
 * invalid title, invalid/non-deck artwork, or any write failure rolls back both
 * the rename revision and the artwork record.
 */
export function saveDeckPresentation(
  connection: DatabaseConnection,
  input: DeckPresentationSave,
): DeckPresentationResult {
  assertCurrentSchema(connection);
  const trimmedTitle = input.title.trim();
  if (!trimmedTitle) throw new Error("A deck name cannot be blank.");
  if (trimmedTitle.length > DECK_TITLE_MAX_LENGTH)
    throw new Error(`Deck names must be ${DECK_TITLE_MAX_LENGTH} characters or fewer.`);

  const save = connection.sqlite.transaction(() => {
    const row = connection.sqlite
      .prepare(`
        SELECT d.id AS deck_id, d.created_at AS deck_created_at, v.*
        FROM decks d
        JOIN deck_heads h ON h.deck_id = d.id
        JOIN deck_versions v ON v.id = h.active_version_id AND v.deck_id = d.id
        WHERE d.id = ?
      `)
      .get(input.deckId) as StoredDeckVersionRow | undefined;
    if (!row) throw new Error("Deck does not exist or has no active version.");
    if (row.id !== input.expectedActiveVersionId) {
      throw new DeckConflictError("Deck changed after it was read; refresh before editing its presentation.");
    }
    const current = readVersionDocument(connection, row);

    if (input.artwork) validateArtworkReference(connection, current, input.artwork);

    let document = current;
    if (trimmedTitle !== current.version.title) {
      document = canonicalizeDeckDocument(
        deckDocumentSchema.parse({
          schemaVersion: 1,
          deckId: current.deckId,
          createdAt: current.createdAt,
          version: {
            ...current.version,
            versionId: input.versionId,
            revision: current.version.revision + 1,
            previousVersionId: current.version.versionId,
            createdAt: input.versionCreatedAt,
            title: trimmedTitle,
          },
        }),
      );
      insertVersion(connection, document);
      const advanced = connection.sqlite
        .prepare(`
          UPDATE deck_heads SET active_version_id = ?
          WHERE deck_id = ? AND active_version_id = ?
        `)
        .run(input.versionId, input.deckId, input.expectedActiveVersionId);
      if (advanced.changes !== 1) {
        throw new DeckConflictError("Deck changed while applying the presentation.");
      }
    }

    if (input.artwork) {
      connection.sqlite
        .prepare(`
          INSERT INTO deck_presentations (deck_id, artwork_printing_id, artwork_face_index)
          VALUES (?, ?, ?)
          ON CONFLICT(deck_id) DO UPDATE SET
            artwork_printing_id = excluded.artwork_printing_id,
            artwork_face_index = excluded.artwork_face_index
        `)
        .run(input.deckId, input.artwork.printingId, input.artwork.faceIndex);
    } else {
      connection.sqlite.prepare("DELETE FROM deck_presentations WHERE deck_id = ?").run(input.deckId);
    }

    return { document, artwork: input.artwork };
  });
  return save.immediate();
}

function storedEntryToContract(row: StoredDeckEntryRow): unknown {
  const identity =
    row.identity_state === "known"
      ? { state: "known", oracleId: row.oracle_id }
      : {
          state: "unknown",
          unresolvedId: row.unresolved_id,
          reason: row.unknown_reason,
          ...(row.unknown_detail === null ? {} : { detail: row.unknown_detail }),
        };
  const printing =
    row.printing_state === "unlocked"
      ? { state: "unlocked" }
      : {
          state: "printing",
          printingId: row.printing_id,
          finish: row.finish_state === "any" ? { state: "any" } : { state: "exact", value: row.finish },
        };
  return {
    entryId: row.entry_id,
    board: row.board,
    quantity: row.quantity,
    name: row.name,
    identity,
    printing,
  };
}

/**
 * Brings a stored preference snapshot up to the current shape at the read boundary.
 * #467: an old free-text `socialPreferences` becomes a neutral policy plus the untouched legacy value;
 * nothing is inferred from it. #1098: the stored bracket target and its old free-text `bracket` and
 * `bracketNote` forms are dropped on read; the immutable row keeps them, so rolling back restores them.
 * #1105: the stored entry `category` column is no longer read or written; old rows keep it, so a rollback restores it.
 * A malformed value stays as is, so the schema reports it.
 */
export function migrateStoredPreferences(stored: unknown): unknown {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return stored;
  let migrated: Record<string, unknown> = { ...(stored as Record<string, unknown>) };
  if ("socialPreferences" in migrated) {
    const { socialPreferences, ...rest } = migrated;
    migrated = {
      ...rest,
      socialPolicy: neutralSocialPolicy(),
      legacySocialPreferences: socialPreferences,
      legacyParsed: false,
    };
  }
  const { bracket: _bracket, bracketTarget: _target, bracketNote: _note, ...kept } = migrated;
  return kept;
}

function readVersionDocument(connection: DatabaseConnection, row: StoredDeckVersionRow): DeckDocument {
  let preferences: unknown;
  try {
    preferences = JSON.parse(row.preferences_json) as unknown;
  } catch (error) {
    throw new Error(`Stored preferences for deck version ${row.id} are not valid JSON.`, {
      cause: error,
    });
  }
  preferences = deckPreferenceSnapshotSchema.parse(migrateStoredPreferences(preferences));
  let tokens: unknown;
  try {
    // A store read at a schema before 25 has no tokens column; it has no stored tokens.
    tokens = row.tokens_json === undefined ? [] : (JSON.parse(row.tokens_json) as unknown);
  } catch (error) {
    throw new Error(`Stored tokens for deck version ${row.id} are not valid JSON.`, {
      cause: error,
    });
  }
  const entries = connection.sqlite
    .prepare("SELECT * FROM deck_entries WHERE version_id = ? ORDER BY entry_id")
    .all(row.id) as StoredDeckEntryRow[];
  return canonicalizeDeckDocument(
    deckDocumentSchema.parse({
      schemaVersion: 1,
      deckId: row.deck_id,
      createdAt: row.deck_created_at,
      version: {
        versionId: row.id,
        revision: row.revision,
        previousVersionId: row.previous_version_id,
        createdAt: row.created_at,
        title: row.title,
        format: row.format,
        notes: row.notes,
        preferences,
        entries: entries.map(storedEntryToContract),
        tokens,
      },
    }),
  );
}

export function getActiveDeck(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
): DeckDocument | undefined {
  assertDeckReadSchema(connection);
  const row = connection.sqlite
    .prepare(`
      SELECT d.id AS deck_id, d.created_at AS deck_created_at, v.*
      FROM decks d
      JOIN deck_heads h ON h.deck_id = d.id
      JOIN deck_versions v ON v.id = h.active_version_id AND v.deck_id = d.id
      WHERE d.id = ?
    `)
    .get(deckId) as StoredDeckVersionRow | undefined;
  return row ? readVersionDocument(connection, row) : undefined;
}

/** An active deck, or a retained `decks` row left by a deck retirement. */
export function getDeckIdState(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
): { state: "active"; document: DeckDocument } | { state: "retained" } | undefined {
  const document = getActiveDeck(connection, deckId);
  if (document) return { state: "active", document };
  return connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(deckId) ? { state: "retained" } : undefined;
}

/** Registered deck ids; a store without the facet reports none. */
function registeredDeckIds(connection: DatabaseConnection): Set<string> {
  if (!hasRegisteredDeckFacet(connection.sqlite)) return new Set();
  try {
    return new Set(connection.sqlite.prepare("SELECT deck_id FROM registered_decks").pluck().all() as string[]);
  } catch {
    return new Set();
  }
}

export function hasDeckVersionChecks(connection: DatabaseConnection): boolean {
  return hasDeckVersionChecksTable(connection.sqlite);
}

interface DeckVersionCheckRow {
  validation_json: string | null;
  validated_at: string | null;
  validation_identity: string | null;
  bracket_json: string | null;
  bracket_at: string | null;
  bracket_identity: string | null;
  bracket_spellbook_attempted: 0 | 1;
}

export function readDeckVersionChecks(connection: DatabaseConnection, deckId: string, versionId: string) {
  if (!hasDeckVersionChecks(connection)) return undefined;
  return connection.sqlite
    .prepare("SELECT * FROM deck_version_checks WHERE deck_id=? AND version_id=?")
    .get(deckId, versionId) as DeckVersionCheckRow | undefined;
}

function readCheckJson(json: string | null | undefined): unknown {
  if (!json) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function readStoredDeckValidation(
  row: Pick<DeckVersionCheckRow, "validation_json" | "validation_identity" | "validated_at"> | undefined,
  deckId: string,
  versionId: string,
): (Extract<CommanderDeckValidationResponse, { state: "evaluated" }> & { validatedAt: string }) | undefined {
  if (!row?.validated_at || !row.validation_identity) return undefined;
  const value = readCheckJson(row.validation_json);
  const parsed = commanderDeckValidationResponseSchema.safeParse({
    ...(typeof value === "object" && value !== null ? value : {}),
    validatedAt: row.validated_at,
  });
  if (
    parsed.success &&
    parsed.data.state === "evaluated" &&
    parsed.data.deckId === deckId &&
    parsed.data.deckVersionId === versionId
  ) {
    return { ...parsed.data, validatedAt: row.validated_at };
  }
}

export function readStoredDeckBracket(row: DeckVersionCheckRow | undefined) {
  return readCheckJson(row?.bracket_json);
}

type DeckVersionCheckWrite = {
  deckId: string;
  versionId: string;
  json: string;
  at: string;
  identity: string;
} & ({ kind: "validation" } | { kind: "bracket"; spellbookAttempted: boolean });

export function saveDeckVersionCheck(connection: DatabaseConnection, check: DeckVersionCheckWrite): void {
  if (check.kind === "validation") {
    connection.sqlite
      .prepare(`
      INSERT INTO deck_version_checks (deck_id,version_id,validation_json,validated_at,validation_identity)
      VALUES (?,?,?,?,?)
      ON CONFLICT (deck_id,version_id) DO UPDATE SET validation_json=excluded.validation_json,
        validated_at=excluded.validated_at, validation_identity=excluded.validation_identity
    `)
      .run(check.deckId, check.versionId, check.json, check.at, check.identity);
    return;
  }
  connection.sqlite
    .prepare(`
    INSERT INTO deck_version_checks (
      deck_id,version_id,bracket_json,bracket_at,bracket_identity,bracket_spellbook_attempted
    ) VALUES (?,?,?,?,?,?)
    ON CONFLICT (deck_id,version_id) DO UPDATE SET bracket_json=excluded.bracket_json, bracket_at=excluded.bracket_at,
      bracket_identity=excluded.bracket_identity, bracket_spellbook_attempted=excluded.bracket_spellbook_attempted
  `)
    .run(check.deckId, check.versionId, check.json, check.at, check.identity, Number(check.spellbookAttempted));
}

export function listDecks(connection: DatabaseConnection): DeckSummary[] {
  assertDeckReadSchema(connection);
  const rows = connection.sqlite
    .prepare(`
      SELECT d.id AS deck_id, d.created_at AS deck_created_at, v.created_at AS version_created_at, v.id AS version_id,
        v.revision, v.title, v.format, COUNT(e.entry_id) AS entry_count,
        COALESCE(SUM(CASE WHEN e.board IN ('commander', 'mainboard') THEN e.quantity ELSE 0 END), 0) AS playable_quantity
      FROM decks d
      JOIN deck_heads h ON h.deck_id = d.id
      JOIN deck_versions v ON v.id = h.active_version_id AND v.deck_id = d.id
      LEFT JOIN deck_entries e ON e.version_id = v.id
      GROUP BY d.id, d.created_at, v.id, v.revision, v.title
      ORDER BY v.title COLLATE NOCASE, d.id
    `)
    .all() as Array<{
    deck_id: string;
    deck_created_at: string;
    version_created_at: string;
    version_id: string;
    revision: number;
    title: string;
    entry_count: number;
    format: DeckDocument["version"]["format"];
    playable_quantity: number;
  }>;
  const commanderRows = connection.sqlite
    .prepare(`
    SELECT h.deck_id, e.identity_state, e.oracle_id
    FROM deck_heads h
    JOIN deck_entries e ON e.version_id = h.active_version_id AND e.board = 'commander'
    ORDER BY h.deck_id, e.entry_id
  `)
    .all() as Array<{ deck_id: string; identity_state: string; oracle_id: string | null }>;
  // One lookup by the few commander ids; joining the oracle_cards view costs 160-240 ms.
  const colorsByOracle = new Map<string, string>();
  const oracleIds = [...new Set(commanderRows.flatMap((row) => (row.oracle_id === null ? [] : [row.oracle_id])))];
  if (oracleIds.length > 0)
    for (const row of connection.sqlite
      .prepare(
        "SELECT oracle_id, color_identity_json FROM oracle_cards WHERE oracle_id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(oracleIds)) as Array<{ oracle_id: string; color_identity_json: string }>)
      colorsByOracle.set(row.oracle_id, row.color_identity_json);
  const commanders = new Map<string, Array<{ identityState: string; colors: string[] | null }>>();
  for (const row of commanderRows) {
    let colors: string[] | null = null;
    const colorJson = row.oracle_id === null ? undefined : colorsByOracle.get(row.oracle_id);
    if (row.identity_state === "known" && colorJson !== undefined) {
      try {
        const value = JSON.parse(colorJson) as unknown;
        colors = Array.isArray(value) && value.every((color) => typeof color === "string") ? value : null;
      } catch {
        colors = null;
      }
    }
    const current = commanders.get(row.deck_id) ?? [];
    current.push({ identityState: row.identity_state, colors });
    commanders.set(row.deck_id, current);
  }
  const order = ["W", "U", "B", "R", "G"] as const;
  const presentationRows = connection.sqlite
    .prepare(`
    SELECT p.deck_id, p.artwork_printing_id, p.artwork_face_index
    FROM deck_presentations p
    JOIN deck_heads h ON h.deck_id = p.deck_id
    WHERE EXISTS (
      SELECT 1 FROM deck_entries e
      WHERE e.version_id = h.active_version_id
        AND e.printing_state = 'printing'
        AND e.printing_id = p.artwork_printing_id
    )
  `)
    .all() as Array<{
    deck_id: string;
    artwork_printing_id: string | null;
    artwork_face_index: number | null;
  }>;
  const presentations = new Map(presentationRows.map((row) => [row.deck_id, row] as const));
  // Type line of each shown artwork face via keyed lookups: joining the catalog union views is very slow.
  const artworkTypeLines = new Map<string, string | null>();
  const artworkRows = presentationRows.filter(
    (row): row is typeof row & { artwork_printing_id: string; artwork_face_index: number } =>
      row.artwork_printing_id !== null && row.artwork_face_index !== null,
  );
  if (artworkRows.length > 0) {
    const typeLineByFace = printingFaceTypeLines(
      connection,
      artworkRows.map((row) => ({ printingId: row.artwork_printing_id, faceIndex: row.artwork_face_index })),
    );
    for (const row of artworkRows)
      artworkTypeLines.set(
        row.deck_id,
        typeLineByFace.get(`${row.artwork_printing_id}:${row.artwork_face_index}`) ?? null,
      );
  }
  const registered = registeredDeckIds(connection);
  const validations = new Map<string, NonNullable<DeckSummary["validation"]>>();
  if (hasDeckVersionChecks(connection)) {
    const checks = connection.sqlite
      .prepare(`
      SELECT c.deck_id, c.version_id, c.validation_json, c.validation_identity, c.validated_at
      FROM deck_version_checks c
      JOIN deck_heads h ON h.deck_id = c.deck_id AND h.active_version_id = c.version_id
      WHERE c.validated_at IS NOT NULL
    `)
      .all() as Array<DeckVersionCheckRow & { deck_id: string; version_id: DeckVersion["versionId"] }>;
    for (const check of checks) {
      const validation = readStoredDeckValidation(check, check.deck_id, check.version_id);
      if (validation) validations.set(check.deck_id, { versionId: check.version_id, state: validation.result.state });
    }
  }
  return rows.map((row) => {
    const commanderEntries = commanders.get(row.deck_id) ?? [];
    const known = commanderEntries.filter((entry) => entry.identityState === "known" && entry.colors !== null);
    const unknownCount = commanderEntries.length - known.length;
    const colors = new Set(known.flatMap((entry) => entry.colors ?? []));
    const presentation = presentations.get(row.deck_id);
    return {
      deckId: row.deck_id as DeckDocument["deckId"],
      createdAt: row.deck_created_at,
      updatedAt: row.version_created_at,
      versionId: row.version_id as DeckVersion["versionId"],
      revision: row.revision,
      title: row.title,
      entryCount: row.entry_count,
      format: row.format,
      playableQuantity: row.playable_quantity,
      commanderColors: order.filter((color) => colors.has(color)),
      commanderColorState:
        commanderEntries.length === 0
          ? "none"
          : unknownCount === commanderEntries.length
            ? "unknown"
            : unknownCount > 0
              ? "partial"
              : "known",
      artwork:
        presentation?.artwork_printing_id != null && presentation.artwork_face_index != null
          ? {
              printingId: presentation.artwork_printing_id as DeckArtworkRef["printingId"],
              faceIndex: presentation.artwork_face_index,
            }
          : null,
      artworkTypeLine: artworkTypeLines.get(row.deck_id) ?? null,
      registered: registered.has(row.deck_id),
      validation: validations.get(row.deck_id) ?? null,
    };
  });
}

export function getDeckVersion(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
  versionId: DeckVersion["versionId"],
): DeckDocument | undefined {
  assertDeckReadSchema(connection);
  const row = connection.sqlite
    .prepare(`
      SELECT d.id AS deck_id, d.created_at AS deck_created_at, v.*
      FROM decks d
      JOIN deck_versions v ON v.deck_id = d.id
      WHERE d.id = ? AND v.id = ?
    `)
    .get(deckId, versionId) as StoredDeckVersionRow | undefined;
  return row ? readVersionDocument(connection, row) : undefined;
}

/**
 * One batched read of the exact in-deck printing faces that can be saved as
 * deck artwork. It joins the user store's deck rows to the active catalog
 * printings/images, so the presentation editor never issues one request per
 * deck printing.
 */
export function listDeckArtOptions(
  connection: DatabaseConnection,
  versionId: DeckVersion["versionId"],
): DeckArtOption[] {
  assertDeckReadSchema(connection);
  // Joining the split store's compound printings/printing_images views scans every
  // retained printing and image (~15 s); read the deck's ids first, then look them up.
  const printingIds = connection.sqlite
    .prepare(`
      SELECT DISTINCT entry.printing_id
      FROM deck_entries entry
      WHERE entry.version_id = ?
        AND entry.printing_state = 'printing'
        AND entry.printing_id IS NOT NULL
    `)
    .pluck()
    .all(versionId) as string[];
  if (printingIds.length === 0) return [];
  const versions = cardVersionFacts(connection, "printing_id", printingIds);
  const paperIds = printingIds.filter((printingId) => versions.get(printingId)?.platforms.includes("paper"));
  if (paperIds.length === 0) return [];
  const paperJson = JSON.stringify(paperIds);
  const rows = connection.sqlite
    .prepare(`
      WITH selected_printings AS MATERIALIZED (
        SELECT printing_id, set_code, collector_number, language
        FROM printings
        WHERE printing_id IN (SELECT value FROM json_each(?))
      ), selected_images AS MATERIALIZED (
        SELECT printing_id, face_index,
          (small_uri_state = 'known' AND small_uri IS NOT NULL) AS small_image
        FROM printing_images
        WHERE printing_id IN (SELECT value FROM json_each(?))
          AND normal_uri_state = 'known' AND normal_uri IS NOT NULL
      )
      SELECT DISTINCT entry.printing_id, image.face_index, entry.name AS canonical_name,
        printing.set_code, printing.collector_number, printing.language, image.small_image
      FROM deck_entries entry
      JOIN selected_printings printing ON printing.printing_id = entry.printing_id
      JOIN selected_images image ON image.printing_id = printing.printing_id
      WHERE entry.version_id = ?
        AND entry.printing_state = 'printing'
      ORDER BY entry.name COLLATE NOCASE, entry.name, printing.set_code COLLATE NOCASE,
        printing.collector_number COLLATE NOCASE, image.face_index
    `)
    .all(paperJson, paperJson, versionId) as Array<{
    printing_id: string;
    face_index: number;
    canonical_name: string;
    set_code: string;
    collector_number: string;
    language: string;
    small_image: number;
  }>;
  const seen = new Set<string>();
  return rows
    .filter((row) => {
      const key = `${row.printing_id}:${row.face_index}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((row) => ({
      printingId: row.printing_id as DeckArtOption["printingId"],
      faceIndex: row.face_index,
      canonicalName: row.canonical_name,
      setCode: row.set_code,
      collectorNumber: row.collector_number,
      language: row.language,
      smallImage: row.small_image === 1,
    }));
}

export function listDeckVersions(connection: DatabaseConnection, deckId: DeckDocument["deckId"]): DeckVersionSummary[] {
  assertDeckReadSchema(connection);
  const rows = connection.sqlite
    .prepare(`
      SELECT v.id, v.revision, v.previous_version_id, v.created_at, v.title,
        CASE WHEN h.active_version_id = v.id THEN 1 ELSE 0 END AS active
      FROM deck_versions v
      JOIN deck_heads h ON h.deck_id = v.deck_id
      WHERE v.deck_id = ?
      ORDER BY v.revision DESC
    `)
    .all(deckId) as Array<{
    id: string;
    revision: number;
    previous_version_id: string | null;
    created_at: string;
    title: string;
    active: number;
  }>;
  return rows.map((row) => ({
    versionId: row.id as DeckVersion["versionId"],
    revision: row.revision,
    previousVersionId: row.previous_version_id as DeckVersion["previousVersionId"],
    createdAt: row.created_at,
    title: row.title,
    active: row.active === 1,
  }));
}
