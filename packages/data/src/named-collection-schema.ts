import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import {
  binderPresentationSchema,
  canonicalNamedCollectionNameKey,
  formatBinderCoverImage,
  parseBinderCoverImage,
  printingImageFaceIndexMaximum,
  printingImageFaceIndexMinimum,
  namedCollectionIdSchema,
  namedCollectionDisplayNameSchema,
  namedCollectionSourceNamespaceSchema,
} from "@mtg-tool/shared";
import { internalCollectionNamespacePrefix, isInternalCollectionNamespace } from "@mtg-tool/shared";
import { maximumCatalogCounter } from "./catalog-reference-control.js";
import { CollectionStoreError } from "./named-collection-store-error.js";

export const namedCollectionTables = ["named_collections"] as const;
const namedCollectionTimestampSchema = z.iso.datetime({ offset: true });
const namedCollectionIdentitySchema = z
  .strictObject({
    id: namedCollectionIdSchema,
    sourceNamespace: namedCollectionSourceNamespaceSchema,
    displayName: namedCollectionDisplayNameSchema,
    nameKey: z.string().min(1).max(200),
    createdAt: namedCollectionTimestampSchema,
    updatedAt: namedCollectionTimestampSchema,
  })
  .superRefine((row, ctx) => {
    if (row.nameKey !== canonicalNamedCollectionNameKey(row.displayName))
      ctx.addIssue({ code: "custom", path: ["nameKey"], message: "Collection name key does not match its label" });
  });
export type NamedCollectionIdentity = z.infer<typeof namedCollectionIdentitySchema>;
const newNamedCollectionSourceNamespaceSchema = z
  .string()
  .regex(/^collection-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
interface NamedCollectionRow {
  id: string;
  source_namespace: string;
  display_name: string;
  name_key: string;
  created_at: string;
  updated_at: string;
  retired_at?: string | null;
}
function identity(row: NamedCollectionRow): NamedCollectionIdentity {
  const parsed = namedCollectionIdentitySchema.parse({
    id: row.id,
    sourceNamespace: row.source_namespace,
    displayName: row.display_name,
    nameKey: row.name_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
  assert.equal(parsed.id, row.id, "Stored collection ID must be canonical");
  assert.equal(parsed.sourceNamespace, row.source_namespace, "Stored collection source must be canonical");
  assert.equal(parsed.displayName, row.display_name, "Stored collection name must be canonical");
  return parsed;
}

/** Raw incremental DDL only; caller owns the transaction and schema authority. */
export function installNamedCollectionSchema(db: Database.Database): void {
  assert(db.inTransaction, "Named collection schema requires a caller-owned transaction");
  db.exec(`CREATE TABLE named_collections(
    id TEXT PRIMARY KEY NOT NULL CHECK(length(id)=36 AND substr(id,9,1)='-' AND substr(id,14,1)='-'
      AND substr(id,19,1)='-' AND substr(id,24,1)='-' AND length(replace(id,'-',''))=32
      AND replace(id,'-','') NOT GLOB '*[^0-9a-f]*'),
    source_namespace TEXT NOT NULL UNIQUE REFERENCES collection_sources(namespace) ON DELETE RESTRICT ON UPDATE RESTRICT,
    display_name TEXT NOT NULL CHECK(display_name=trim(display_name) AND length(display_name) BETWEEN 1 AND 100),
    name_key TEXT NOT NULL UNIQUE CHECK(length(name_key) BETWEEN 1 AND 200),
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TRIGGER named_collections_identity_immutable BEFORE UPDATE ON named_collections
      WHEN NEW.id IS NOT OLD.id OR NEW.source_namespace IS NOT OLD.source_namespace OR NEW.created_at IS NOT OLD.created_at
      BEGIN SELECT RAISE(ABORT,'Collection identity and source binding are immutable'); END;`);
  for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
    const prefix = `production_reference_v1_named_collections_${operation.toLowerCase()}`;
    db.exec(`CREATE TRIGGER ${quote(prefix + "_gate")} BEFORE ${operation} ON named_collections BEGIN
      SELECT CASE WHEN (SELECT count(*) FROM catalog_reference_control)!=1 THEN RAISE(ABORT,'Missing catalog reference control') END;
      SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys)!=1 OR (SELECT recursive_triggers FROM pragma_recursive_triggers)!=1
        THEN RAISE(ABORT,'Required catalog writer pragmas disabled') END;
      SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
        THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
      SELECT CASE WHEN (SELECT reference_epoch FROM catalog_reference_control WHERE id=1)>=${maximumCatalogCounter}
        THEN RAISE(ABORT,'Catalog reference epoch exhausted') END;
    END;
    CREATE TRIGGER ${quote(prefix + "_advance")} AFTER ${operation} ON named_collections BEGIN
      UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
    END`);
  }
  installBinderPresentationSchema(db);
}

/** One optional accent/cover row per binder; absence means no stored presentation. */
export const namedCollectionPresentationTables = ["named_collection_presentations"] as const;

export function installBinderPresentationSchema(db: Database.Database): void {
  assert(db.inTransaction, "Binder presentation schema requires a caller-owned transaction");
  // Dev/legacy stores built without the split catalog registry still need the
  // referenced table for binder deletes; a production store already has it.
  db.exec(`CREATE TABLE IF NOT EXISTS catalog_image_identities(printing_id TEXT NOT NULL,face_index INTEGER NOT NULL,
    PRIMARY KEY(printing_id,face_index));`);
  db.exec(`CREATE TABLE named_collection_presentations(
    collection_id TEXT PRIMARY KEY NOT NULL REFERENCES named_collections(id) ON DELETE CASCADE ON UPDATE CASCADE,
    accent_color TEXT CHECK(accent_color IS NULL OR accent_color GLOB
      '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]'),
    cover_printing_id TEXT,
    cover_face_index INTEGER,
    cover_size TEXT CHECK(cover_size IS NULL OR cover_size IN ('small','normal')),
    CHECK((cover_printing_id IS NULL AND cover_face_index IS NULL AND cover_size IS NULL)
      OR (cover_printing_id IS NOT NULL AND cover_face_index IS NOT NULL AND cover_size IS NOT NULL
        AND cover_face_index BETWEEN ${printingImageFaceIndexMinimum} AND ${printingImageFaceIndexMaximum})),
    CHECK(accent_color IS NOT NULL OR cover_printing_id IS NOT NULL),
    FOREIGN KEY(cover_printing_id,cover_face_index) REFERENCES catalog_image_identities(printing_id,face_index)
      ON DELETE RESTRICT ON UPDATE CASCADE);`);
  for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
    const prefix = `production_reference_v1_named_collection_presentations_${operation.toLowerCase()}`;
    db.exec(`CREATE TRIGGER ${quote(prefix + "_gate")} BEFORE ${operation} ON named_collection_presentations BEGIN
      SELECT CASE WHEN (SELECT count(*) FROM catalog_reference_control)!=1 THEN RAISE(ABORT,'Missing catalog reference control') END;
      SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys)!=1 OR (SELECT recursive_triggers FROM pragma_recursive_triggers)!=1
        THEN RAISE(ABORT,'Required catalog writer pragmas disabled') END;
      SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
        THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
      SELECT CASE WHEN (SELECT reference_epoch FROM catalog_reference_control WHERE id=1)>=${maximumCatalogCounter}
        THEN RAISE(ABORT,'Catalog reference epoch exhausted') END;
    END;
    CREATE TRIGGER ${quote(prefix + "_advance")} AFTER ${operation} ON named_collection_presentations BEGIN
      UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
    END`);
  }
}

export function hasBinderPresentationFacet(db: Database.Database): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collection_presentations'").get(),
  );
}

export interface StoredBinderPresentation {
  accentColor: string | null;
  coverImage: string | null;
}

const absentBinderPresentation: StoredBinderPresentation = { accentColor: null, coverImage: null };

interface BinderPresentationRow {
  accent_color: string | null;
  cover_printing_id: string | null;
  cover_face_index: number | null;
  cover_size: string | null;
}
const binderPresentationColumns = "accent_color,cover_printing_id,cover_face_index,cover_size";

function storedPresentation(row: BinderPresentationRow): StoredBinderPresentation {
  assert(
    row.cover_printing_id === null ||
      (row.cover_face_index !== null && (row.cover_size === "small" || row.cover_size === "normal")),
    "Binder cover reference is incomplete",
  );
  const coverImage =
    row.cover_printing_id === null
      ? null
      : formatBinderCoverImage({
          printingId: row.cover_printing_id,
          faceIndex: row.cover_face_index!,
          size: row.cover_size as "small" | "normal",
        });
  return binderPresentationSchema.parse({ accentColor: row.accent_color, coverImage });
}

/** Missing table or row is the explicit "no stored presentation" state. */
export function getBinderPresentation(db: Database.Database, idInput: unknown): StoredBinderPresentation {
  if (!hasBinderPresentationFacet(db)) return absentBinderPresentation;
  const id = namedCollectionIdSchema.parse(idInput);
  const row = db
    .prepare(`SELECT ${binderPresentationColumns} FROM named_collection_presentations WHERE collection_id=?`)
    .get(id) as BinderPresentationRow | undefined;
  return row ? storedPresentation(row) : absentBinderPresentation;
}

export function listBinderPresentations(db: Database.Database): Map<string, StoredBinderPresentation> {
  if (!hasBinderPresentationFacet(db)) return new Map();
  const presentations = new Map<string, StoredBinderPresentation>();
  for (const row of db
    .prepare(`SELECT collection_id,${binderPresentationColumns} FROM named_collection_presentations`)
    .iterate() as Iterable<BinderPresentationRow & { collection_id: string }>)
    presentations.set(row.collection_id, storedPresentation(row));
  return presentations;
}

interface BinderPresentationPatch {
  accentColor?: unknown;
  coverImage?: unknown;
}

/** Caller-transaction-only upsert; an explicit null clears one field and both null removes the row. */
function writeBinderPresentation(
  db: Database.Database,
  idInput: unknown,
  input: BinderPresentationPatch,
): StoredBinderPresentation {
  assert(db.inTransaction, "Binder presentation writes require the guarded caller transaction");
  assert(
    hasBinderPresentationFacet(db),
    "Binder accent and cover need the binder-presentation storage upgrade on this store",
  );
  const id = namedCollectionIdSchema.parse(idInput);
  const current = getBinderPresentation(db, id);
  const next = binderPresentationSchema.parse({
    accentColor: input.accentColor === undefined ? current.accentColor : input.accentColor,
    coverImage: input.coverImage === undefined ? current.coverImage : input.coverImage,
  });
  if (next.accentColor === null && next.coverImage === null) {
    db.prepare("DELETE FROM named_collection_presentations WHERE collection_id=?").run(id);
  } else {
    const cover = next.coverImage === null ? null : parseBinderCoverImage(next.coverImage);
    assert(next.coverImage === null || cover, "Binder cover reference is invalid");
    // A cover is a catalog image reference: refuse before the FK fails as a raw
    // SqliteError. A face only in the user store's identities is still valid.
    if (
      cover &&
      !db
        .prepare("SELECT 1 FROM catalog_image_identities WHERE printing_id=? AND face_index=?")
        .get(cover.printingId, cover.faceIndex)
    )
      throw new CollectionStoreError(
        "That binder cover image is not available on this store; choose another cover.",
        "binder-cover-image-unavailable",
      );
    db.prepare(
      `INSERT INTO named_collection_presentations(collection_id,accent_color,cover_printing_id,cover_face_index,cover_size)
       VALUES(?,?,?,?,?)
       ON CONFLICT(collection_id) DO UPDATE SET accent_color=excluded.accent_color,
         cover_printing_id=excluded.cover_printing_id,cover_face_index=excluded.cover_face_index,cover_size=excluded.cover_size`,
    ).run(id, next.accentColor, cover?.printingId ?? null, cover?.faceIndex ?? null, cover?.size ?? null);
  }
  return next;
}

export function validateBinderPresentationRows(db: Database.Database): void {
  if (!hasBinderPresentationFacet(db)) return;
  for (const row of db
    .prepare(`SELECT collection_id,${binderPresentationColumns} FROM named_collection_presentations`)
    .iterate() as Iterable<BinderPresentationRow & { collection_id: string }>) {
    storedPresentation(row);
    assert(
      db.prepare("SELECT 1 FROM named_collections WHERE id=?").get(row.collection_id),
      "Binder presentation is missing its binder",
    );
  }
}

/**
 * Exact V2 metadata facet. V1 remains untouched above so every pinned V1
 * schema hash and its read/write behavior stay byte-compatible.
 */
const namedCollectionRetirementIndex = "named_collections_active_name_key";
const namedCollectionRetirementTriggers = `CREATE UNIQUE INDEX ${namedCollectionRetirementIndex}
    ON named_collections(name_key) WHERE retired_at IS NULL;
  CREATE TRIGGER named_collections_identity_immutable BEFORE UPDATE ON named_collections
    WHEN NEW.id IS NOT OLD.id OR NEW.source_namespace IS NOT OLD.source_namespace OR NEW.created_at IS NOT OLD.created_at
    BEGIN SELECT RAISE(ABORT,'Collection identity and source binding are immutable'); END;`;

const namedCollectionDeletablePrimaryMarker = "named_collections_deletable_primary_facet";

/**
 * V3 removes the primary-source retirement CHECK so every binder is deletable.
 * The marker trigger is the facet probe; the exact schema hash stays authority.
 */
const namedCollectionDeletablePrimaryTable = `CREATE TABLE named_collections(
    id TEXT PRIMARY KEY NOT NULL CHECK(length(id)=36 AND substr(id,9,1)='-' AND substr(id,14,1)='-'
      AND substr(id,19,1)='-' AND substr(id,24,1)='-' AND length(replace(id,'-',''))=32
      AND replace(id,'-','') NOT GLOB '*[^0-9a-f]*'),
    source_namespace TEXT NOT NULL UNIQUE REFERENCES collection_sources(namespace) ON DELETE RESTRICT ON UPDATE RESTRICT,
    display_name TEXT NOT NULL CHECK(display_name=trim(display_name) AND length(display_name) BETWEEN 1 AND 100),
    name_key TEXT NOT NULL CHECK(length(name_key) BETWEEN 1 AND 200),
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
    retired_at TEXT CHECK(retired_at IS NULL OR (retired_at=trim(retired_at) AND length(retired_at) BETWEEN 1 AND 64)))`;
const namedCollectionDeletablePrimaryMarkerSql = `CREATE TRIGGER ${namedCollectionDeletablePrimaryMarker}
    AFTER INSERT ON named_collections BEGIN SELECT 1; END;`;

/** Install V3 (deletable primary) only on an empty named metadata facet. */
export function installNamedCollectionRetirementSchema(db: Database.Database): void {
  assert(db.inTransaction, "Named collection retirement schema requires a caller-owned transaction");
  db.exec(namedCollectionDeletablePrimaryTable);
  db.exec(namedCollectionRetirementTriggers);
  db.exec(namedCollectionDeletablePrimaryMarkerSql);
  installNamedCollectionRetirementGates(db);
  installBinderPresentationSchema(db);
}

function installNamedCollectionRetirementGates(db: Database.Database): void {
  for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
    const prefix = `production_reference_v1_named_collections_${operation.toLowerCase()}`;
    db.exec(`CREATE TRIGGER ${quote(prefix + "_gate")} BEFORE ${operation} ON named_collections BEGIN
      SELECT CASE WHEN (SELECT count(*) FROM catalog_reference_control)!=1 THEN RAISE(ABORT,'Missing catalog reference control') END;
      SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys)!=1 OR (SELECT recursive_triggers FROM pragma_recursive_triggers)!=1
        THEN RAISE(ABORT,'Required catalog writer pragmas disabled') END;
      SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
        THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
      SELECT CASE WHEN (SELECT reference_epoch FROM catalog_reference_control WHERE id=1)>=${maximumCatalogCounter}
        THEN RAISE(ABORT,'Catalog reference epoch exhausted') END;
    END;
    CREATE TRIGGER ${quote(prefix + "_advance")} AFTER ${operation} ON named_collections BEGIN
      UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
    END`);
  }
}

/** Precise V2/V3 evidence; exact pinned schema hash remains the final authority. */
export function hasNamedCollectionRetirementFacet(db: Database.Database): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collections'").get()) return false;
  const column = db.prepare("SELECT 1 FROM pragma_table_info('named_collections') WHERE name='retired_at'").get();
  const index = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=? AND tbl_name='named_collections'")
    .get(namedCollectionRetirementIndex);
  return Boolean(column && index);
}

/** V3 marker: the primary-source retirement CHECK is gone, so any binder is deletable. */
export function hasNamedCollectionDeletablePrimaryFacet(db: Database.Database): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?")
      .get(namedCollectionDeletablePrimaryMarker),
  );
}

export type NamedCollectionRetirementFacetState = "absent" | "exact" | "malformed";

/**
 * Reads branch only on this exact facet shape. `hasNamedCollectionRetirementFacet`
 * intentionally stays a cheap column/index probe; this stricter check rejects a
 * mixed V1/V2 table (for example `ALTER TABLE` plus a partial index) instead of
 * silently treating it as the reviewed V2 DDL. The verified schema hash remains
 * the final read/write authority.
 */
export function namedCollectionRetirementFacetState(db: Database.Database): NamedCollectionRetirementFacetState {
  const metadata = db.prepare("SELECT type,sql FROM sqlite_master WHERE name='named_collections'").get() as
    | { type: string; sql: string | null }
    | undefined;
  if (!metadata) return "absent";
  if (metadata.type !== "table") return "malformed";
  const column = db.prepare("SELECT 1 FROM pragma_table_info('named_collections') WHERE name='retired_at'").get();
  const index = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=? AND tbl_name='named_collections'")
    .get(namedCollectionRetirementIndex) as { sql: string | null } | undefined;
  if (!column && !index) return "absent";
  if (!column || !index || !metadata.sql) return "malformed";
  const primaryCheck =
    /\bCHECK\s*\(\s*source_namespace\s*!=\s*'primary-collection'\s+OR\s+retired_at\s+IS\s+NULL\s*\)/iu.test(
      metadata.sql,
    );
  // Exactly one of the V2 CHECK and the V3 marker must be present.
  if (primaryCheck === hasNamedCollectionDeletablePrimaryFacet(db)) return "malformed";
  if (
    !/\bCHECK\s*\(\s*retired_at\s+IS\s+NULL\s+OR\b/iu.test(metadata.sql) ||
    !/\bWHERE\s+retired_at\s+IS\s+NULL\b/iu.test(index.sql ?? "")
  )
    return "malformed";
  // Exact V2 has exactly three unique indexes: the primary key, the source
  // binding and the reviewed partial active-name index. V1 keeps an additional
  // inline UNIQUE on name_key, so a mixed `ALTER TABLE` copy is rejected here.
  const uniqueIndexes = (db.pragma("index_list('named_collections')") as { name: string; unique: number }[])
    .filter((row) => row.unique === 1)
    .map((row) => row.name);
  if (uniqueIndexes.length !== 3) return "malformed";
  const columns = (name: string) => (db.pragma(`index_info('${name}')`) as { name: string }[]).map((row) => row.name);
  const idIndex = uniqueIndexes.find((name) => columns(name).join(",") === "id");
  const sourceIndex = uniqueIndexes.find((name) => columns(name).join(",") === "source_namespace");
  const activeIndex = uniqueIndexes.find(
    (name) => name === namedCollectionRetirementIndex && columns(name).join(",") === "name_key",
  );
  if (!idIndex || !sourceIndex || !activeIndex) return "malformed";
  return "exact";
}

/** SQL predicate for current named-collection rows; V1 stays on its original query. */
export function namedCollectionActivePredicate(db: Database.Database, alias = "c"): string {
  assert.match(alias, /^[A-Za-z_][A-Za-z0-9_]*$/u, "Named collection alias is invalid");
  const state = namedCollectionRetirementFacetState(db);
  if (state === "malformed") throw new Error("Named collection retirement metadata is malformed");
  return state === "exact" ? `${alias}.retired_at IS NULL` : "1";
}

/** V2 persisted-row validation; V1 uses validateNamedCollectionRows unchanged. */
export function validateNamedCollectionRetirementRows(db: Database.Database): void {
  const rows = db.prepare("SELECT * FROM named_collections").iterate() as Iterable<NamedCollectionRow>;
  for (const row of rows) {
    const item = identity(row);
    if (row.retired_at !== null && row.retired_at !== undefined) namedCollectionTimestampSchema.parse(row.retired_at);
    assert(
      db.prepare("SELECT 1 FROM collection_sources WHERE namespace=?").get(item.sourceNamespace),
      "Missing collection source",
    );
  }
  assert.equal(
    db
      .prepare(
        `SELECT count(*) FROM (SELECT name_key FROM named_collections
          WHERE retired_at IS NULL GROUP BY name_key HAVING count(*)>1)`,
      )
      .pluck()
      .get(),
    0,
    "Active collection names must be unique",
  );
}

/**
 * Active-name collision probe used by create/import/restore/rename. Retired
 * rows retain their historical `name_key`; identity and source-namespace
 * collisions remain global and are checked separately by callers.
 */
export function findActiveNamedCollectionNameCollision(
  db: Database.Database,
  nameKeyInput: unknown,
  exceptIdInput?: unknown,
): string | undefined {
  const nameKey = z.string().min(1).max(200).parse(nameKeyInput);
  const exceptId = exceptIdInput === undefined ? undefined : namedCollectionIdSchema.parse(exceptIdInput);
  const state = namedCollectionRetirementFacetState(db);
  if (state === "malformed") throw new Error("Named collection retirement metadata is malformed");
  const activeFilter = state === "exact" ? " AND retired_at IS NULL" : "";
  const exceptFilter = exceptId === undefined ? "" : " AND id<>?";
  const args: string[] = exceptId === undefined ? [nameKey] : [nameKey, exceptId];
  return db
    .prepare(`SELECT id FROM named_collections WHERE name_key=?${activeFilter}${exceptFilter}`)
    .pluck()
    .get(...args) as string | undefined;
}

export interface NamedCollectionRenameInput {
  id: unknown;
  displayName: unknown;
  expectedDisplayName: unknown;
  updatedAt: unknown;
  /** Undefined fields keep their stored value; null clears one. */
  presentation?: BinderPresentationPatch;
  /** Observed values; a changed field refuses the write instead of overwriting. */
  expectedPresentation?: BinderPresentationPatch;
}

// The rename outcome is a total, atomic result. Identity, source binding,
// creation time, source kind, heads, lots, history and decks are never touched;
// only display_name, name_key and updated_at change. All comparisons and the
// write happen against one caller-owned transaction so the expected label can
// never be validated apart from the update it guards.
export type NamedCollectionRenameOutcome =
  | {
      state: "renamed";
      id: string;
      displayName: string;
      previousDisplayName: string;
      accentColor: string | null;
      coverImage: string | null;
    }
  | {
      state: "no-op";
      id: string;
      displayName: string;
      previousDisplayName: string;
      accentColor: string | null;
      coverImage: string | null;
    }
  | { state: "not-found" }
  | { state: "stale-name"; id: string }
  | { state: "stale-presentation"; id: string }
  | { state: "name-collision"; id: string };

export function renameNamedCollectionIdentity(
  db: Database.Database,
  input: NamedCollectionRenameInput,
): NamedCollectionRenameOutcome {
  assert(db.inTransaction, "Collection rename requires the guarded caller transaction");
  const id = namedCollectionIdSchema.parse(input.id);
  const displayName = namedCollectionDisplayNameSchema.parse(input.displayName);
  const expected = namedCollectionDisplayNameSchema.parse(input.expectedDisplayName);
  const updatedAt = namedCollectionTimestampSchema.parse(input.updatedAt);
  const current = getNamedCollectionIdentity(db, id);
  if (!current) return { state: "not-found" };
  if (current.displayName !== expected) return { state: "stale-name", id };
  const currentPresentation = getBinderPresentation(db, id);
  const expectedPresentation = input.expectedPresentation;
  if (
    (expectedPresentation?.accentColor !== undefined &&
      currentPresentation.accentColor !== expectedPresentation.accentColor) ||
    (expectedPresentation?.coverImage !== undefined &&
      currentPresentation.coverImage !== expectedPresentation.coverImage)
  )
    return { state: "stale-presentation", id };
  const nextPresentation = binderPresentationSchema.parse({
    accentColor:
      input.presentation?.accentColor === undefined ? currentPresentation.accentColor : input.presentation.accentColor,
    coverImage:
      input.presentation?.coverImage === undefined ? currentPresentation.coverImage : input.presentation.coverImage,
  });
  const presentationChanged =
    nextPresentation.accentColor !== currentPresentation.accentColor ||
    nextPresentation.coverImage !== currentPresentation.coverImage;
  const nextKey = canonicalNamedCollectionNameKey(displayName);
  if (displayName === current.displayName && !presentationChanged)
    return {
      state: "no-op",
      id,
      displayName: current.displayName,
      previousDisplayName: current.displayName,
      ...nextPresentation,
    };
  if (displayName !== current.displayName) {
    const collision = findActiveNamedCollectionNameCollision(db, nextKey, id);
    if (collision) return { state: "name-collision", id };
    db.prepare("UPDATE named_collections SET display_name=?,name_key=?,updated_at=? WHERE id=?").run(
      displayName,
      nextKey,
      updatedAt,
      id,
    );
  } else {
    // A presentation-only edit is still a metadata write and advances the
    // guarded revision epoch; identity, source binding and heads stay untouched.
    db.prepare("UPDATE named_collections SET updated_at=? WHERE id=?").run(updatedAt, id);
  }
  if (presentationChanged) writeBinderPresentation(db, id, nextPresentation);
  return { state: "renamed", id, displayName, previousDisplayName: current.displayName, ...nextPresentation };
}

const namedCollectionLifecycleColumns = "id,source_namespace,display_name,name_key,created_at,updated_at,retired_at";
interface NamedCollectionLifecycleRow extends NamedCollectionRow {
  retired_at: string | null;
}

export interface NamedCollectionIdentityOptions {
  /** Internal history/restore/schema proof only. Normal reads must use the default. */
  includeRetired?: boolean;
  /** Deck-owned hidden sources ("New cards"). Only callers that must see them opt in. */
  includeInternal?: boolean;
}

export function getNamedCollectionIdentity(
  db: Database.Database,
  idInput: unknown,
  options: NamedCollectionIdentityOptions = {},
): NamedCollectionIdentity | undefined {
  const id = namedCollectionIdSchema.parse(idInput);
  const state = namedCollectionRetirementFacetState(db);
  if (state === "malformed") throw new Error("Named collection retirement metadata is malformed");
  const activeFilter = !options.includeRetired && state === "exact" ? " AND retired_at IS NULL" : "";
  const row = db.prepare(`SELECT * FROM named_collections WHERE id=?${activeFilter}`).get(id) as
    | NamedCollectionRow
    | undefined;
  return row ? identity(row) : undefined;
}

export function listNamedCollectionIdentities(
  db: Database.Database,
  options: NamedCollectionIdentityOptions = {},
): NamedCollectionIdentity[] {
  const state = namedCollectionRetirementFacetState(db);
  if (state === "malformed") throw new Error("Named collection retirement metadata is malformed");
  const conditions = [
    ...(!options.includeRetired && state === "exact" ? ["retired_at IS NULL"] : []),
    ...(options.includeInternal ? [] : [`source_namespace NOT LIKE '${internalCollectionNamespacePrefix}%'`]),
  ];
  const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
  return (db.prepare(`SELECT * FROM named_collections${where} ORDER BY name_key,id`).all() as NamedCollectionRow[]).map(
    identity,
  );
}

export interface RetireNamedCollectionInput {
  id: unknown;
  expectedDisplayName: unknown;
  expectedActiveSnapshotId: unknown;
  retiredAt: unknown;
}

export type RetireNamedCollectionOutcome =
  | { state: "retired"; id: string; displayName: string; retiredAt: string; replayed: boolean }
  | { state: "metadata-unsupported" }
  | { state: "not-found" }
  | { state: "internal-protected"; id: string }
  | { state: "stale-name"; id: string }
  | { state: "stale-head"; id: string }
  | { state: "already-retired"; id: string; retiredAt: string };

export interface RestoreNamedCollectionInput {
  id: unknown;
  expectedDisplayName: unknown;
  expectedActiveSnapshotId: unknown;
  expectedRetiredAt: unknown;
  restoredAt: unknown;
  displayName?: unknown;
}

export type RestoreNamedCollectionOutcome =
  | { state: "restored"; id: string; displayName: string }
  | { state: "metadata-unsupported" }
  | { state: "not-found" }
  | { state: "stale-name"; id: string }
  | { state: "stale-head"; id: string }
  | { state: "not-retired"; id: string }
  | { state: "stale-retirement"; id: string; retiredAt: string }
  | { state: "name-collision"; id: string };

const expectedActiveSnapshotIdSchema = z.union([z.string().min(1).max(200), z.null()]);
export const primaryCollectionSourceNamespace = "primary-collection";

function lifecycleRow(db: Database.Database, id: string): NamedCollectionLifecycleRow | undefined {
  return db.prepare(`SELECT ${namedCollectionLifecycleColumns} FROM named_collections WHERE id=?`).get(id) as
    | NamedCollectionLifecycleRow
    | undefined;
}

function activeSnapshotIdForSource(db: Database.Database, sourceNamespace: string): string | null {
  const row = db
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
    .get(sourceNamespace) as { active_snapshot_id: string } | undefined;
  return row?.active_snapshot_id ?? null;
}

function assertLifecycleWriteChangedOnly(
  before: NamedCollectionLifecycleRow,
  after: NamedCollectionLifecycleRow,
  allowed: readonly string[],
  operation: string,
): void {
  const permitted = new Set(allowed);
  for (const key of Object.keys(before) as (keyof NamedCollectionLifecycleRow)[]) {
    if (!permitted.has(key))
      assert.equal(after[key], before[key], `Collection ${operation} changed unexpected column ${key}`);
  }
}

/**
 * Caller-transaction-only retirement CAS. The update changes only `retired_at`
 * and `updated_at`; source binding, heads, snapshots, lots and history are
 * untouched. A retry is accepted only for the exact retirement timestamp
 * produced by the prepared plan.
 */
export function retireNamedCollectionIdentity(
  db: Database.Database,
  input: RetireNamedCollectionInput,
): RetireNamedCollectionOutcome {
  assert(db.inTransaction, "Collection retirement requires the guarded caller transaction");
  const id = namedCollectionIdSchema.parse(input.id);
  const expectedDisplayName = namedCollectionDisplayNameSchema.parse(input.expectedDisplayName);
  const expectedHead = expectedActiveSnapshotIdSchema.parse(input.expectedActiveSnapshotId);
  const retiredAt = namedCollectionTimestampSchema.parse(input.retiredAt);
  if (namedCollectionRetirementFacetState(db) !== "exact") return { state: "metadata-unsupported" };
  const before = lifecycleRow(db, id);
  if (!before) return { state: "not-found" };
  if (isInternalCollectionNamespace(before.source_namespace)) return { state: "internal-protected", id };
  if (before.display_name !== expectedDisplayName) return { state: "stale-name", id };
  if (activeSnapshotIdForSource(db, before.source_namespace) !== expectedHead) return { state: "stale-head", id };
  if (before.retired_at !== null) {
    if (before.retired_at === retiredAt && before.updated_at === retiredAt)
      return {
        state: "retired",
        id,
        displayName: before.display_name,
        retiredAt,
        replayed: true,
      };
    return { state: "already-retired", id, retiredAt: before.retired_at };
  }
  const changed = db
    .prepare("UPDATE named_collections SET retired_at=?,updated_at=? WHERE id=? AND retired_at IS NULL")
    .run(retiredAt, retiredAt, id);
  assert.equal(changed.changes, 1, "Collection retirement CAS changed no row");
  const after = lifecycleRow(db, id);
  assert(after, "Retired collection disappeared");
  assert.equal(after.retired_at, retiredAt, "Collection retirement did not persist");
  assert.equal(after.updated_at, retiredAt, "Collection retirement timestamp differs");
  assertLifecycleWriteChangedOnly(before, after, ["retired_at", "updated_at"], "retirement");
  return { state: "retired", id, displayName: before.display_name, retiredAt, replayed: false };
}

/**
 * Caller-transaction-only restore CAS. The update changes only `retired_at`,
 * `updated_at` and, when explicitly requested, the label/name key. It never
 * rewrites heads, snapshots, lots, source binding or allocation rows.
 */
export function restoreNamedCollectionIdentity(
  db: Database.Database,
  input: RestoreNamedCollectionInput,
): RestoreNamedCollectionOutcome {
  assert(db.inTransaction, "Collection restore requires the guarded caller transaction");
  const id = namedCollectionIdSchema.parse(input.id);
  const expectedDisplayName = namedCollectionDisplayNameSchema.parse(input.expectedDisplayName);
  const expectedHead = expectedActiveSnapshotIdSchema.parse(input.expectedActiveSnapshotId);
  const expectedRetiredAt = namedCollectionTimestampSchema.parse(input.expectedRetiredAt);
  const restoredAt = namedCollectionTimestampSchema.parse(input.restoredAt);
  const displayName =
    input.displayName === undefined ? undefined : namedCollectionDisplayNameSchema.parse(input.displayName);
  if (namedCollectionRetirementFacetState(db) !== "exact") return { state: "metadata-unsupported" };
  const before = lifecycleRow(db, id);
  if (!before) return { state: "not-found" };
  if (before.display_name !== expectedDisplayName) return { state: "stale-name", id };
  if (activeSnapshotIdForSource(db, before.source_namespace) !== expectedHead) return { state: "stale-head", id };
  if (before.retired_at === null) return { state: "not-retired", id };
  if (before.retired_at !== expectedRetiredAt) return { state: "stale-retirement", id, retiredAt: before.retired_at };
  const restoredDisplayName = displayName ?? before.display_name;
  const restoredKey = canonicalNamedCollectionNameKey(restoredDisplayName);
  if (findActiveNamedCollectionNameCollision(db, restoredKey, id)) return { state: "name-collision", id };
  const labelChanged = restoredDisplayName !== before.display_name;
  const changed = labelChanged
    ? db
        .prepare(
          `UPDATE named_collections SET retired_at=NULL,updated_at=?,display_name=?,name_key=?
            WHERE id=? AND retired_at=?`,
        )
        .run(restoredAt, restoredDisplayName, restoredKey, id, expectedRetiredAt)
    : db
        .prepare("UPDATE named_collections SET retired_at=NULL,updated_at=? WHERE id=? AND retired_at=?")
        .run(restoredAt, id, expectedRetiredAt);
  assert.equal(changed.changes, 1, "Collection restore CAS changed no row");
  const after = lifecycleRow(db, id);
  assert(after, "Restored collection disappeared");
  assert.equal(after.retired_at, null, "Collection restore did not persist");
  assert.equal(after.updated_at, restoredAt, "Collection restore timestamp differs");
  assert.equal(after.display_name, restoredDisplayName, "Collection restore label differs");
  assert.equal(after.name_key, restoredKey, "Collection restore name key differs");
  assertLifecycleWriteChangedOnly(
    before,
    after,
    labelChanged ? ["retired_at", "updated_at", "display_name", "name_key"] : ["retired_at", "updated_at"],
    "restore",
  );
  return { state: "restored", id, displayName: restoredDisplayName };
}
export interface CreateEmptyNamedCollectionInput {
  collectionId: string;
  sourceNamespace: string;
  snapshotId: string;
  displayName: string;
  createdAt: string;
  accentColor?: unknown;
  coverImage?: unknown;
}

/** Caller-transaction-only empty binder: source, one empty snapshot, head and identity. */
export function createEmptyNamedCollection(
  db: Database.Database,
  input: CreateEmptyNamedCollectionInput,
): NamedCollectionIdentity {
  assert(db.inTransaction, "Collection creation requires the guarded caller transaction");
  const id = namedCollectionIdSchema.parse(input.collectionId);
  const sourceNamespace = newNamedCollectionSourceNamespaceSchema.parse(input.sourceNamespace);
  const displayName = namedCollectionDisplayNameSchema.parse(input.displayName);
  const snapshotId = z.string().min(1).max(200).parse(input.snapshotId);
  const createdAt = namedCollectionTimestampSchema.parse(input.createdAt);
  if (findActiveNamedCollectionNameCollision(db, canonicalNamedCollectionNameKey(displayName)))
    throw new Error("An active collection already uses that name");
  assert(
    !db.prepare("SELECT 1 FROM collection_sources WHERE namespace=?").get(sourceNamespace),
    "Collection source already exists",
  );
  db.prepare("INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES(?,'manual',?,?)").run(
    sourceNamespace,
    createdAt,
    createdAt,
  );
  db.prepare(
    "INSERT INTO collection_snapshots(id,source_namespace,previous_snapshot_id,import_batch_id,operation,created_at) VALUES(?,?,NULL,NULL,'manual-edit',?)",
  ).run(snapshotId, sourceNamespace, createdAt);
  db.prepare("INSERT INTO collection_source_heads(source_namespace,active_snapshot_id) VALUES(?,?)").run(
    sourceNamespace,
    snapshotId,
  );
  const created = insertIdentity(db, {
    id,
    sourceNamespace,
    displayName,
    nameKey: canonicalNamedCollectionNameKey(displayName),
    createdAt,
    updatedAt: createdAt,
  });
  // A plain binder still creates on a store that predates this facet; only a
  // requested accent or cover needs the presentation upgrade.
  if ((input.accentColor ?? null) !== null || (input.coverImage ?? null) !== null)
    writeBinderPresentation(db, id, { accentColor: input.accentColor, coverImage: input.coverImage });
  return created;
}

export function validateNamedCollectionRows(db: Database.Database): void {
  for (const row of db.prepare("SELECT * FROM named_collections").iterate() as Iterable<NamedCollectionRow>) {
    const item = identity(row);
    assert(
      db.prepare("SELECT 1 FROM collection_sources WHERE namespace=?").get(item.sourceNamespace),
      "Missing collection source",
    );
  }
  validateBinderPresentationRows(db);
}
function insertIdentity(db: Database.Database, value: NamedCollectionIdentity): NamedCollectionIdentity {
  assert(db.inTransaction, "Collection metadata writes require the guarded caller transaction");
  const parsed = namedCollectionIdentitySchema.parse(value);
  db.prepare(
    "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES(?,?,?,?,?,?)",
  ).run(parsed.id, parsed.sourceNamespace, parsed.displayName, parsed.nameKey, parsed.createdAt, parsed.updatedAt);
  return parsed;
}

/** Fixture/core adapter only: no standalone transaction and no implicit import/append. */
export function createNamedImportedCollection(
  db: Database.Database,
  input: NamedCollectionIdentity,
): NamedCollectionIdentity {
  assert(db.inTransaction, "Collection creation requires a guarded caller transaction");
  const parsed = namedCollectionIdentitySchema.parse(input);
  newNamedCollectionSourceNamespaceSchema.parse(parsed.sourceNamespace);
  assert(
    !db.prepare("SELECT 1 FROM collection_sources WHERE namespace=?").get(parsed.sourceNamespace),
    "Collection source already exists",
  );
  assert(!findActiveNamedCollectionNameCollision(db, parsed.nameKey), "An active collection already uses that name");
  db.prepare("INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES(?,'import',?,?)").run(
    parsed.sourceNamespace,
    parsed.createdAt,
    parsed.updatedAt,
  );
  return insertIdentity(db, parsed);
}

export interface NamedCollectionBackfillReport {
  identities: NamedCollectionIdentity[];
  mainSourceInserted: boolean;
  expectedEpochAdvance: string;
}
/** Preserve every source kind/namespace; metadata is a separate identity layer. */
export function backfillNamedCollectionIdentities(
  db: Database.Database,
  timestampInput: unknown,
): NamedCollectionBackfillReport {
  assert(db.inTransaction, "Collection backfill requires a guarded caller transaction");
  const timestamp = namedCollectionTimestampSchema.parse(timestampInput);
  assert.equal(
    db.prepare("SELECT count(*) FROM named_collections").pluck().get(),
    0,
    "Collection backfill requires an empty new table",
  );
  const mainSourceInserted = !db.prepare("SELECT 1 FROM collection_sources WHERE namespace='primary-collection'").get();
  if (mainSourceInserted)
    db.prepare(
      "INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES('primary-collection','import',?,?)",
    ).run(timestamp, timestamp);
  const sources = db.prepare("SELECT namespace,source_kind FROM collection_sources ORDER BY namespace").all() as {
    namespace: string;
    source_kind: string;
  }[];
  const used = new Set<string>();
  const identities: NamedCollectionIdentity[] = [];
  // Reserve the main label before any fallback label is chosen.
  used.add(canonicalNamedCollectionNameKey("Main collection"));
  let imported = 0,
    manual = 0;
  for (const source of sources) {
    assert(
      source.source_kind === "import" || source.source_kind === "manual",
      "Unsupported existing collection source kind",
    );
    let displayName =
      source.namespace === "primary-collection"
        ? "Main collection"
        : source.source_kind === "manual"
          ? `Manual collection ${++manual}`
          : `Imported collection ${++imported}`;
    let key = canonicalNamedCollectionNameKey(displayName);
    if (source.namespace !== "primary-collection") {
      let suffix = 2;
      const base = displayName;
      while (used.has(key)) {
        displayName = `${base} (${suffix++})`;
        key = canonicalNamedCollectionNameKey(displayName);
      }
      used.add(key);
    }
    identities.push(
      insertIdentity(db, {
        id: randomUUID(),
        sourceNamespace: source.namespace,
        displayName,
        nameKey: key,
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    );
  }
  return {
    identities,
    mainSourceInserted,
    expectedEpochAdvance: String(identities.length + (mainSourceInserted ? 1 : 0)),
  };
}
