import { Buffer } from "node:buffer";
import type {
  CollectionCandidate,
  CollectionCandidatesResponse,
  NamedCollectionHistoryEntry,
  NamedCollectionHistoryPage,
  NamedCollectionItem,
  NamedCollectionKind,
  NamedCollectionOverviewBreakdown,
  NamedCollectionReviewPage,
  NamedCollectionSelectionLot,
  NamedCollectionSetProgressPage,
  NamedCollectionSummary,
} from "@mtg-tool/shared";
import {
  isInternalCollectionNamespace,
  namedCollectionIdSchema,
  overviewColorKeys,
  overviewRarityKeys,
  overviewTypeKeys,
  parseBinderCoverImage,
  registeredDeckSourceNamespace,
} from "@mtg-tool/shared";
import { type CsvRecord, parseCsvRecords } from "./collection-csv.js";
import {
  type CollectionCsvExport,
  exportCurrentCollectionCsv,
  exportCurrentCollectionText,
  neutralHeadersWithOptional,
} from "./collection-export.js";
import {
  type CollectionOwnedCopy,
  type CollectionReviewItem,
  type CollectionReviewOptions,
  type CollectionSetProgressOptions,
  getCollectionCandidatePage,
  getCollectionCardGroups,
  getCollectionOwnedCopies,
  getCollectionOverviewTotals,
  getCollectionReviewPage,
  getCollectionSetProgressPage,
} from "./collection-store.js";
import { csvField, encodeCsvText } from "./csv-text.js";
import type { DatabaseConnection } from "./database.js";
import { knownTypeLine, printingFaceTypeLines } from "./deck-store.js";
import { manaboxCollectionCsvModernHeaders } from "./manabox-csv.js";
import {
  getBinderPresentation,
  getNamedCollectionIdentity,
  listBinderPresentations,
  listNamedCollectionIdentities,
  type NamedCollectionIdentity,
} from "./named-collection-schema.js";
import { centsToAmount, readCollectionWeekChange } from "./price-history.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";
import { isRetiredPrimary } from "./retired-primary.js";

export interface NamedCollectionDestinationSummary {
  collectionId: string;
  displayName: string;
  kind: "import" | "manual";
}

export type NamedCollectionDestinationList =
  | { state: "unavailable"; reason: "named-collection-metadata-absent" }
  | { state: "available"; destinations: NamedCollectionDestinationSummary[] };

export class NamedCollectionReadIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NamedCollectionReadIntegrityError";
  }
}

/**
 * A complete, honest all-collections file cannot be produced from the current
 * rows. This is a representability refusal, not corrupt metadata: callers map
 * it to a conflict and never receive a partial CSV.
 */
export class NamedCollectionExportRepresentabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NamedCollectionExportRepresentabilityError";
  }
}

const METADATA_ABSENT_REASON = "named-collection-metadata-absent" as const;

const allNamedCollectionsCsvFormat = "manabox-all-collections-csv" as const;
const allNamedCollectionsCsvAdapterVersion = "manabox-all-collections-v1" as const;
const allNamedCollectionsCsvHeaders = ["Binder Name", "Binder Type", ...manaboxCollectionCsvModernHeaders] as const;
const genericAllNamedCollectionsCsvFormat = "generic-all-collections-csv" as const;
const genericAllNamedCollectionsCsvAdapterVersion = "generic-all-collections-v1" as const;
const allNamedCollectionsBinderType = "binder";
const MAX_ALL_NAMED_COLLECTIONS_ROWS = 100_000;
const MAX_ALL_NAMED_COLLECTIONS_BYTES = 25 * 1024 * 1024;

// Legacy Main collection source namespace. It is the explicit target of
// compatibility hydration; it is never used as a fallback for an unknown
// public collection ID.
const MAIN_COLLECTION_SOURCE_NAMESPACE = "primary-collection";

interface ResolvedNamedCollection {
  identity: NamedCollectionIdentity;
  kind: NamedCollectionKind;
}

export type NamedCollectionScope =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "not-found" }
  | {
      state: "available";
      collectionId: string;
      displayName: string;
      kind: NamedCollectionKind;
      sourceNamespace: string;
      activeSnapshotId: string | null;
    };

export function hasNamedCollectionMetadata(connection: DatabaseConnection): boolean {
  const metadata = connection.sqlite.prepare("SELECT type FROM sqlite_master WHERE name = 'named_collections'").get() as
    | { type: string }
    | undefined;
  if (metadata && metadata.type !== "table") {
    throw new NamedCollectionReadIntegrityError("Named collection metadata is not a table.");
  }
  return metadata !== undefined;
}

/**
 * Cheap fail-closed binding check for one resolved source. A valid collection is
 * either entirely empty (no head, no retained snapshots) or has a head that
 * points at an existing snapshot owned by the same source. A head pointing at
 * another source's or a missing snapshot, or retained history without a head,
 * is an integrity failure rather than a silently empty page.
 */
function assertNamedCollectionHeadBinding(connection: DatabaseConnection, sourceNamespace: string): string | null {
  const head = connection.sqlite
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
    .get(sourceNamespace) as { active_snapshot_id: string } | undefined;
  if (!head) {
    const retained = connection.sqlite
      .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
      .pluck()
      .get(sourceNamespace) as number;
    if (retained > 0) {
      throw new NamedCollectionReadIntegrityError("Named collection retains history without an active snapshot.");
    }
    return null;
  }
  const snapshot = connection.sqlite
    .prepare("SELECT source_namespace FROM collection_snapshots WHERE id = ?")
    .get(head.active_snapshot_id) as { source_namespace: string } | undefined;
  if (!snapshot || snapshot.source_namespace !== sourceNamespace) {
    throw new NamedCollectionReadIntegrityError(
      "Named collection active snapshot is missing or belongs to another source.",
    );
  }
  return head.active_snapshot_id;
}

function registeredSources(connection: DatabaseConnection): Map<string, string> {
  return new Map(
    registeredDeckTitles(connection).map(({ deckId, collectionId }) => [
      registeredDeckSourceNamespace(deckId),
      collectionId,
    ]),
  );
}

function resolvedNamedCollections(connection: DatabaseConnection, ownedOnly = false): ResolvedNamedCollection[] {
  let identities: ReturnType<typeof listNamedCollectionIdentities>;
  try {
    identities = listNamedCollectionIdentities(connection.sqlite, { includeInternal: ownedOnly });
    if (ownedOnly) {
      const registered = registeredSources(connection);
      identities = identities.filter(
        ({ id, sourceNamespace }) =>
          !isInternalCollectionNamespace(sourceNamespace) || registered.get(sourceNamespace) === id,
      );
    }
  } catch {
    throw new NamedCollectionReadIntegrityError("Named collection identity metadata is malformed.");
  }
  const sourceKind = connection.sqlite.prepare("SELECT source_kind FROM collection_sources WHERE namespace = ?");

  const resolved: ResolvedNamedCollection[] = [];
  for (const identity of identities) {
    const row = sourceKind.get(identity.sourceNamespace) as { source_kind: string } | undefined;
    if (!row) {
      throw new NamedCollectionReadIntegrityError("Named collection source is missing.");
    }
    if (row.source_kind !== "import" && row.source_kind !== "manual") {
      throw new NamedCollectionReadIntegrityError("Named collection source kind is malformed.");
    }
    assertNamedCollectionHeadBinding(connection, identity.sourceNamespace);
    resolved.push({ identity, kind: row.source_kind });
  }
  return resolved;
}

/**
 * Read-only destination adapter. Metadata absence is an explicit unavailable
 * result. Once metadata exists, every named collection identity is validated by
 * the persisted schema validator and every referenced collection source must
 * exist with an import/manual kind; malformed or missing rows are integrity
 * failures rather than silently filtered destinations.
 */
export function listNamedCollectionDestinations(connection: DatabaseConnection): NamedCollectionDestinationList {
  if (!hasNamedCollectionMetadata(connection)) {
    return { state: "unavailable", reason: METADATA_ABSENT_REASON };
  }

  const destinations: NamedCollectionDestinationSummary[] = resolvedNamedCollections(connection).map(
    ({ identity, kind }) => ({
      collectionId: identity.id,
      displayName: identity.displayName,
      kind,
    }),
  );

  return { state: "available", destinations };
}

export interface NamedCollectionScopeOptions {
  /**
   * Allocation and the registered deck's own display must see its deck-owned
   * source. Every public/user-facing read keeps the default and returns not-found.
   */
  allowInternal?: boolean;
}

/**
 * Resolve one public collection ID to its validated internal source binding.
 * A malformed or unknown public ID is an explicit not-found; the caller owns
 * request-shape validation and must never fall back to Main or another source.
 */
export function resolveNamedCollectionScope(
  connection: DatabaseConnection,
  idInput: unknown,
  options: NamedCollectionScopeOptions = {},
): NamedCollectionScope {
  if (!hasNamedCollectionMetadata(connection)) {
    return { state: "unavailable", reason: METADATA_ABSENT_REASON };
  }
  if (!namedCollectionIdSchema.safeParse(idInput).success) return { state: "not-found" };

  let identity: NamedCollectionIdentity | undefined;
  try {
    identity = getNamedCollectionIdentity(connection.sqlite, idInput);
  } catch {
    throw new NamedCollectionReadIntegrityError("Named collection identity metadata is malformed.");
  }
  if (!identity) return { state: "not-found" };
  if (!options.allowInternal && isInternalCollectionNamespace(identity.sourceNamespace)) return { state: "not-found" };

  const row = connection.sqlite
    .prepare("SELECT source_kind FROM collection_sources WHERE namespace = ?")
    .get(identity.sourceNamespace) as { source_kind: string } | undefined;
  if (!row) throw new NamedCollectionReadIntegrityError("Named collection source is missing.");
  if (row.source_kind !== "import" && row.source_kind !== "manual") {
    throw new NamedCollectionReadIntegrityError("Named collection source kind is malformed.");
  }
  const activeSnapshotId = assertNamedCollectionHeadBinding(connection, identity.sourceNamespace);

  return {
    state: "available",
    collectionId: identity.id,
    displayName: identity.displayName,
    kind: row.source_kind,
    sourceNamespace: identity.sourceNamespace,
    activeSnapshotId,
  };
}

/**
 * The explicit legacy Main target. It resolves the one well-known Main source
 * without accepting a public ID, so it can never be reached through an unknown
 * collection ID. When named metadata exists the identity bound to Main supplies
 * the public UUID and canonical label; the stable source namespace is retained
 * internally and never published by callers.
 */
export interface MainCollectionTarget {
  sourceNamespace: string;
  collectionId?: string;
  displayName: string;
  activeSnapshotId: string | null;
}

export function resolveMainCollectionTarget(connection: DatabaseConnection): MainCollectionTarget {
  const activeSnapshotId = assertNamedCollectionHeadBinding(connection, MAIN_COLLECTION_SOURCE_NAMESPACE);
  let collectionId: string | undefined;
  let displayName = "Main collection";
  if (hasNamedCollectionMetadata(connection)) {
    const row = connection.sqlite
      .prepare("SELECT id FROM named_collections WHERE source_namespace = ?")
      .get(MAIN_COLLECTION_SOURCE_NAMESPACE) as { id: string } | undefined;
    if (row) {
      const identity = getNamedCollectionIdentity(connection.sqlite, row.id);
      if (identity) {
        collectionId = identity.id;
        displayName = identity.displayName;
      }
    }
  }
  return {
    sourceNamespace: MAIN_COLLECTION_SOURCE_NAMESPACE,
    ...(collectionId ? { collectionId } : {}),
    displayName,
    activeSnapshotId,
  };
}

export type CollectionHolder =
  | { kind: "binder"; collectionId: string; displayName: string }
  | { kind: "deck"; deckId: string; displayName: string };

/** Who each stored source belongs to. A retired binder no longer represents owned cards. */
export function readCollectionHolders(connection: DatabaseConnection): Map<string, CollectionHolder | "retired"> {
  const holders = new Map<string, CollectionHolder | "retired">();
  if (!hasNamedCollectionMetadata(connection)) return holders;
  const active = new Set(
    listNamedCollectionIdentities(connection.sqlite, { includeInternal: true }).map(({ id }) => id),
  );
  for (const { id, sourceNamespace, displayName } of listNamedCollectionIdentities(connection.sqlite, {
    includeInternal: true,
    includeRetired: true,
  }))
    holders.set(sourceNamespace, active.has(id) ? { kind: "binder", collectionId: id, displayName } : "retired");
  for (const { deckId, title } of registeredDeckTitles(connection))
    holders.set(registeredDeckSourceNamespace(deckId), { kind: "deck", deckId, displayName: title });
  return holders;
}

export interface NamedCollectionCsvExport {
  format: CollectionCsvExport["format"];
  rows: number;
  quantity: number;
  content: string;
}

export type NamedCollectionExportResult =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "not-found" }
  | { state: "available"; export: NamedCollectionCsvExport };

export interface NamedCollectionTextExport {
  format: "collection-text";
  rows: number;
  quantity: number;
  content: string;
}

export type NamedCollectionTextExportResult =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "not-found" }
  | { state: "available"; export: NamedCollectionTextExport };

/**
 * Scoped maintenance export for exactly one public collection. The public
 * result intentionally drops the source namespace and adapter version so a
 * caller cannot echo internal identity in a header or JSON envelope.
 */
export function exportNamedCollectionCsv(
  connection: DatabaseConnection,
  idInput: unknown,
  options: { format?: NamedCollectionCsvExport["format"] } = {},
): NamedCollectionExportResult {
  const scope = resolveNamedCollectionScope(connection, idInput);
  if (scope.state !== "available") return scope;
  const exported = exportCurrentCollectionCsv(connection, scope.sourceNamespace, options);
  return {
    state: "available",
    export: {
      format: exported.format,
      rows: exported.rows,
      quantity: exported.quantity,
      content: exported.content,
    },
  };
}

/**
 * Scoped text export for exactly one public collection. It uses the same
 * resolved scope and integrity checks as the CSV path, then publishes only the
 * quantity/name lines and bounded totals (never the internal source namespace).
 */
export function exportNamedCollectionText(
  connection: DatabaseConnection,
  idInput: unknown,
): NamedCollectionTextExportResult {
  const scope = resolveNamedCollectionScope(connection, idInput);
  if (scope.state !== "available") return scope;
  const exported = exportCurrentCollectionText(connection, scope.sourceNamespace);
  return {
    state: "available",
    export: {
      format: exported.format,
      rows: exported.rows,
      quantity: exported.quantity,
      content: exported.content,
    },
  };
}

export interface AllNamedCollectionsCsvExport {
  content: string;
  format: typeof allNamedCollectionsCsvFormat | typeof genericAllNamedCollectionsCsvFormat;
  adapterVersion: typeof allNamedCollectionsCsvAdapterVersion | typeof genericAllNamedCollectionsCsvAdapterVersion;
  rows: number;
  quantity: number;
  includedCollections: number;
  omittedEmptyCollections: number;
}

export type AllNamedCollectionsCsvExportResult =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "available"; export: AllNamedCollectionsCsvExport };

function inReadTransaction<T>(connection: DatabaseConnection, run: () => T): T {
  // A verified read lease already holds one request transaction. Reusing it
  // preserves the exact WAL snapshot and avoids nesting a second transaction.
  if (connection.sqlite.inTransaction) return run();
  connection.sqlite.exec("BEGIN DEFERRED");
  try {
    const result = run();
    connection.sqlite.exec("COMMIT");
    return result;
  } catch (error) {
    if (connection.sqlite.inTransaction) connection.sqlite.exec("ROLLBACK");
    throw error;
  }
}

function assertUniqueSourceBindings(resolved: readonly ResolvedNamedCollection[]): void {
  const seen = new Set<string>();
  for (const { identity } of resolved) {
    if (seen.has(identity.sourceNamespace)) {
      throw new NamedCollectionReadIntegrityError("Named collection source is bound to more than one identity.");
    }
    seen.add(identity.sourceNamespace);
  }
}

/**
 * Main is a compatibility source that becomes a named identity during
 * hydration. If any primary evidence survives without exactly one active
 * identity, refuse rather than silently omitting it from "all collections".
 */
function assertPrimaryCollectionBinding(
  connection: DatabaseConnection,
  resolved: readonly ResolvedNamedCollection[],
): void {
  const primaryIdentities = resolved.filter(
    ({ identity }) => identity.sourceNamespace === MAIN_COLLECTION_SOURCE_NAMESPACE,
  );
  if (primaryIdentities.length > 1) {
    throw new NamedCollectionReadIntegrityError("Primary collection is bound to more than one identity.");
  }
  if (primaryIdentities.length === 1) return;
  // A retired primary is absent from the active list, so re-check its retained binding here.
  if (isRetiredPrimary(connection, MAIN_COLLECTION_SOURCE_NAMESPACE)) {
    assertNamedCollectionHeadBinding(connection, MAIN_COLLECTION_SOURCE_NAMESPACE);
    return;
  }

  const source = connection.sqlite
    .prepare("SELECT 1 FROM collection_sources WHERE namespace = ?")
    .get(MAIN_COLLECTION_SOURCE_NAMESPACE);
  const head = connection.sqlite
    .prepare("SELECT 1 FROM collection_source_heads WHERE source_namespace = ?")
    .get(MAIN_COLLECTION_SOURCE_NAMESPACE);
  const snapshot = connection.sqlite
    .prepare("SELECT 1 FROM collection_snapshots WHERE source_namespace = ? LIMIT 1")
    .get(MAIN_COLLECTION_SOURCE_NAMESPACE);
  if (source || head || snapshot) {
    throw new NamedCollectionReadIntegrityError("Primary collection source has no active named collection identity.");
  }
}

function activeSnapshotForSource(connection: DatabaseConnection, sourceNamespace: string): string | null {
  const head = connection.sqlite
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
    .get(sourceNamespace) as { active_snapshot_id: string } | undefined;
  return head?.active_snapshot_id ?? null;
}

function bindUniqueMemberships(
  connection: DatabaseConnection,
  snapshotId: string | null,
  boundLotIds: Set<string>,
): number {
  if (!snapshotId) return 0;
  const before = boundLotIds.size;
  const rows = connection.sqlite
    .prepare("SELECT inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ?")
    .iterate(snapshotId) as Iterable<{ inventory_lot_id: string }>;
  for (const { inventory_lot_id } of rows) {
    if (boundLotIds.has(inventory_lot_id)) {
      throw new NamedCollectionReadIntegrityError(
        "Named collection membership binds one inventory lot more than once.",
      );
    }
    boundLotIds.add(inventory_lot_id);
    if (boundLotIds.size > MAX_ALL_NAMED_COLLECTIONS_ROWS) {
      throw new NamedCollectionExportRepresentabilityError("All collections exceed the 100,000-row export limit.");
    }
  }
  return boundLotIds.size - before;
}

function safeBinderName(displayName: string): string {
  // The single-collection ManaBox formatter refuses formula-leading text rather
  // than prefixing it. Use the same refusal for the membership label so the
  // combined file cannot introduce an unprotected spreadsheet formula.
  if (encodeCsvText(displayName) !== displayName) {
    throw new NamedCollectionExportRepresentabilityError(
      "A binder name requires formula-safe text protection and cannot be exported in this CSV format.",
    );
  }
  return displayName;
}

function parseCollectionExportRows(exported: CollectionCsvExport, generic: boolean): CsvRecord[] {
  let records: CsvRecord[];
  try {
    records = parseCsvRecords(exported.content);
  } catch {
    throw new NamedCollectionReadIntegrityError("Generated collection CSV is malformed.");
  }
  const header = records[0];
  if (!header) throw new NamedCollectionReadIntegrityError("Generated collection CSV is missing its header.");
  const expectedHeaders = generic ? neutralHeadersWithOptional : manaboxCollectionCsvModernHeaders;
  if (
    header.fields.length !== expectedHeaders.length ||
    header.fields.some((headerName, index) => headerName !== expectedHeaders[index])
  ) {
    if (generic)
      throw new NamedCollectionReadIntegrityError("Generated neutral collection CSV header is inconsistent.");
    throw new NamedCollectionExportRepresentabilityError(
      "This archive cannot be exported as one all-collections CSV because a non-empty collection has legacy, partial or unsupported Signed/Proxy metadata. Export it individually as Text or CSV.",
    );
  }
  const dataRows = records.slice(1);
  if (dataRows.length !== exported.rows) {
    throw new NamedCollectionReadIntegrityError("Collection CSV row count is inconsistent.");
  }
  for (const row of dataRows) {
    if (row.fields.length !== expectedHeaders.length) {
      throw new NamedCollectionReadIntegrityError("Collection CSV row shape is inconsistent.");
    }
  }
  return dataRows;
}

/**
 * Read-only all-collections CSV. Each non-empty active binder contributes one
 * row per active lot. Empty binders are omitted and counted. The default uses
 * the modern ManaBox overview shape. The neutral format records binder membership
 * as Location and always includes the Misprint, Altered, Signed and Proxy columns.
 * The whole result is built and bounded before anything is published, and no
 * internal source namespace or snapshot identity escapes this function.
 */
export function exportAllNamedCollectionsCsv(
  connection: DatabaseConnection,
  format: AllNamedCollectionsCsvExport["format"] = allNamedCollectionsCsvFormat,
): AllNamedCollectionsCsvExportResult {
  if (!hasNamedCollectionMetadata(connection)) {
    return { state: "unavailable", reason: METADATA_ABSENT_REASON };
  }

  const generic = format === genericAllNamedCollectionsCsvFormat;
  return inReadTransaction(connection, () => {
    const resolved = resolvedNamedCollections(connection);
    assertUniqueSourceBindings(resolved);
    assertPrimaryCollectionBinding(connection, resolved);

    const boundLotIds = new Set<string>();
    const headerLine = (generic ? ["Location", ...neutralHeadersWithOptional] : allNamedCollectionsCsvHeaders).join(
      ",",
    );
    const lines = [headerLine];
    let bytes = Buffer.byteLength(headerLine, "utf8") + 2;
    let rows = 0;
    let quantity = 0;
    let includedCollections = 0;
    let omittedEmptyCollections = 0;

    for (const { identity } of resolved) {
      const snapshotId = activeSnapshotForSource(connection, identity.sourceNamespace);
      const expectedRows = bindUniqueMemberships(connection, snapshotId, boundLotIds);

      let exported: CollectionCsvExport;
      try {
        exported = exportCurrentCollectionCsv(connection, identity.sourceNamespace, {
          format: generic ? "generic-collection-csv" : "manabox-collection-csv",
          allColumns: generic,
        });
      } catch (error) {
        throw new NamedCollectionExportRepresentabilityError(
          error instanceof Error && error.message
            ? error.message
            : "A collection cannot be represented in the all-collections CSV.",
        );
      }

      if (exported.rows !== expectedRows) {
        throw new NamedCollectionReadIntegrityError("Named collection export is missing source inventory members.");
      }
      if (exported.rows === 0) {
        if (exported.quantity !== 0) {
          throw new NamedCollectionReadIntegrityError("Empty named collection reports a non-zero quantity.");
        }
        omittedEmptyCollections += 1;
        continue;
      }
      if (!snapshotId || exported.snapshotId !== snapshotId) {
        throw new NamedCollectionReadIntegrityError("Named collection export head is inconsistent.");
      }
      if (!Number.isSafeInteger(exported.rows) || exported.rows < 1) {
        throw new NamedCollectionReadIntegrityError("Named collection export row count is invalid.");
      }

      const binderFields = generic
        ? [encodeCsvText(identity.displayName)]
        : [safeBinderName(identity.displayName), allNamedCollectionsBinderType];
      const dataRows = parseCollectionExportRows(exported, generic);
      let collectionQuantity = 0;
      for (const row of dataRows) {
        const quantityText = row.fields[6]!;
        if (!/^[0-9]+$/u.test(quantityText)) {
          throw new NamedCollectionReadIntegrityError("Named collection export quantity is not an integer.");
        }
        const rowQuantity = Number(quantityText);
        if (!Number.isSafeInteger(rowQuantity) || rowQuantity <= 0) {
          throw new NamedCollectionReadIntegrityError("Named collection export quantity is out of range.");
        }
        collectionQuantity += rowQuantity;
        if (!Number.isSafeInteger(collectionQuantity)) {
          throw new NamedCollectionReadIntegrityError("Named collection export quantity total is out of range.");
        }

        const line = [...binderFields, ...row.fields].map(csvField).join(",");
        const lineBytes = Buffer.byteLength(line, "utf8") + 2;
        rows += 1;
        if (rows > MAX_ALL_NAMED_COLLECTIONS_ROWS) {
          throw new NamedCollectionExportRepresentabilityError("All collections exceed the 100,000-row export limit.");
        }
        bytes += lineBytes;
        if (bytes > MAX_ALL_NAMED_COLLECTIONS_BYTES) {
          throw new NamedCollectionExportRepresentabilityError("All collections exceed the 25 MiB export limit.");
        }
        lines.push(line);
      }
      if (collectionQuantity !== exported.quantity) {
        throw new NamedCollectionReadIntegrityError("Collection CSV quantity total is inconsistent.");
      }
      quantity += collectionQuantity;
      if (!Number.isSafeInteger(quantity)) {
        throw new NamedCollectionReadIntegrityError("All-collections quantity total is out of range.");
      }
      includedCollections += 1;
    }

    const content = `${lines.join("\r\n")}\r\n`;
    if (Buffer.byteLength(content, "utf8") > MAX_ALL_NAMED_COLLECTIONS_BYTES) {
      throw new NamedCollectionExportRepresentabilityError("All collections exceed the 25 MiB export limit.");
    }
    return {
      state: "available" as const,
      export: {
        content,
        format,
        adapterVersion: generic ? genericAllNamedCollectionsCsvAdapterVersion : allNamedCollectionsCsvAdapterVersion,
        rows,
        quantity,
        includedCollections,
        omittedEmptyCollections,
      },
    };
  });
}

export type NamedCollectionOverviewList =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "available"; collections: NamedCollectionSummary[] };

/** Public overview: every named collection with its own independent totals. */
export function listNamedCollectionOverview(
  connection: DatabaseConnection,
  ownedOnly = false,
): NamedCollectionOverviewList {
  if (!hasNamedCollectionMetadata(connection)) {
    return { state: "unavailable", reason: METADATA_ABSENT_REASON };
  }
  const resolved = resolvedNamedCollections(connection, ownedOnly);
  // One grouped pass rather than a full page read per collection.
  const totals = getCollectionOverviewTotals(
    connection,
    resolved.map((collection) => collection.identity.sourceNamespace),
    ownedOnly,
  );
  const presentations = listBinderPresentations(connection.sqlite);
  const coverTypeLines = printingFaceTypeLines(
    connection,
    [...presentations.values()].flatMap((presentation) => {
      const cover = presentation.coverImage ? parseBinderCoverImage(presentation.coverImage) : null;
      return cover ? [{ printingId: cover.printingId, faceIndex: cover.faceIndex }] : [];
    }),
  );
  const collections = resolved.map((collection): NamedCollectionSummary => {
    const summary = totals.get(collection.identity.sourceNamespace);
    const presentation = presentations.get(collection.identity.id);
    const cover = presentation?.coverImage ? parseBinderCoverImage(presentation.coverImage) : null;
    return {
      collectionId: collection.identity.id,
      displayName: collection.identity.displayName,
      accentColor: presentation?.accentColor ?? null,
      coverImage: presentation?.coverImage ?? null,
      coverTypeLine: cover ? (coverTypeLines.get(`${cover.printingId}:${cover.faceIndex}`) ?? null) : null,
      kind: collection.kind,
      activeSnapshotId: summary?.activeSnapshotId ?? null,
      totalLots: summary?.totalLots ?? 0,
      totalQuantity: summary?.totalQuantity ?? 0,
      currentValue: summary?.currentValue ?? {
        state: "unknown",
        reason: "no-known-prices",
        pricedLots: 0,
        pricedQuantity: 0,
      },
    };
  });
  return { state: "available", collections };
}

type OverviewKey<K extends readonly string[]> = K[number];
const colorNames = { W: "white", U: "blue", B: "black", R: "red", G: "green" } as const;
// The deck stats order (Land first, so Dryad Arbor counts as a land); a Battle has no row of its own.
const overviewTypePriority = [
  "land",
  "creature",
  "planeswalker",
  "battle",
  "instant",
  "sorcery",
  "artifact",
  "enchantment",
] as const;

function overviewType(typeLine: string | null | undefined): OverviewKey<typeof overviewTypeKeys> {
  const front = typeLine?.split(" // ")[0]?.toLowerCase() ?? "";
  const match = overviewTypePriority.find((type) => new RegExp(`\\b${type}\\b`).test(front));
  return match === undefined || match === "battle" ? "other" : match;
}

/** A face's own colours; split and adventure faces carry only a mana cost. Null when neither is known. */
function faceColors(factsJson: string): string[] | null {
  const facts = JSON.parse(factsJson) as Record<"colors" | "manaCost", { state?: string; value?: unknown } | undefined>;
  if (facts.colors?.state === "known" && Array.isArray(facts.colors.value)) return facts.colors.value;
  if (facts.manaCost?.state === "known" && typeof facts.manaCost.value === "string")
    return facts.manaCost.value.match(/[WUBRG]/g) ?? [];
  return null;
}

function overviewColor(colors: Set<string> | undefined): OverviewKey<typeof overviewColorKeys> {
  if (!colors) return "other";
  if (colors.size > 1) return "multicolor";
  const [only] = colors;
  return only ? (colorNames[only as keyof typeof colorNames] ?? "other") : "colorless";
}

/**
 * Copies per source binder for one registered deck. A move writes the binder's snapshot and then the
 * deck's with the same timestamp (moveCollectionLots), so the binder is the snapshot just before the
 * one a deck lot first appears in.
 * shortcut: a deck lot split by a later partial return has no such pair and is left out; follow the
 * replaced lot if that ever shows up as missing copies.
 */
const deckOriginSql = `
  SELECT (
    SELECT binder.source_namespace FROM collection_snapshots binder
    WHERE binder.rowid = (SELECT max(earlier.rowid) FROM collection_snapshots earlier WHERE earlier.rowid < origin.first)
      AND binder.created_at = (SELECT created_at FROM collection_snapshots WHERE rowid = origin.first)
  ) AS sourceNamespace, sum(origin.quantity) AS quantity
  FROM (
    SELECT lot.quantity AS quantity, (
      SELECT min(snapshot.rowid) FROM collection_snapshot_lots seen
      JOIN collection_snapshots snapshot ON snapshot.id = seen.snapshot_id
      WHERE seen.inventory_lot_id = lot.id
    ) AS first
    FROM collection_source_heads head
    JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    WHERE head.source_namespace = ?
  ) origin
  GROUP BY 1`;

export interface OverviewPriceHistory {
  history: DatabaseConnection;
  now: Date;
}

export type NamedCollectionOwnedCopies =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "available"; copies: CollectionOwnedCopy[] };

/** Exact printings and finishes held in any active named binder, from the overview's copy source. */
export function listNamedCollectionOwnedCopies(connection: DatabaseConnection): NamedCollectionOwnedCopies {
  if (!hasNamedCollectionMetadata(connection)) return { state: "unavailable", reason: METADATA_ABSENT_REASON };
  const namespaces = resolvedNamedCollections(connection).map(({ identity }) => identity.sourceNamespace);
  return { state: "available", copies: getCollectionOwnedCopies(connection, namespaces) };
}

/**
 * The whole collection by color, type and rarity, its price change this week and the registered decks.
 * Counts the same copies as `listNamedCollectionOverview`; a registered deck's copies left their binders
 * and are in neither.
 */
export function getNamedCollectionOverviewBreakdown(
  connection: DatabaseConnection,
  prices?: OverviewPriceHistory,
  collectionId?: unknown,
): NamedCollectionOverviewBreakdown {
  if (!hasNamedCollectionMetadata(connection)) return { state: "unavailable", reason: METADATA_ABSENT_REASON };
  const allBinders = collectionId === undefined;
  let binders = new Map<string, NamedCollectionIdentity>();
  let namespaces: string[];
  if (allBinders) {
    // Registered decks need the public identities for their source binder names.
    binders = new Map(resolvedNamedCollections(connection).map(({ identity }) => [identity.sourceNamespace, identity]));
    namespaces = [...binders.keys()];
  } else {
    const scope = resolveNamedCollectionScope(connection, collectionId);
    if (scope.state !== "available") return scope;
    namespaces = [scope.sourceNamespace];
  }
  const groups = getCollectionCardGroups(connection, namespaces);

  // Single-table lookups by id: joining these catalog views makes SQLite materialize them whole.
  const rarities = new Map<string, string>();
  for (const row of connection.sqlite
    .prepare(
      "SELECT printing_id, rarity FROM printings WHERE rarity_state = 'known' AND printing_id IN (SELECT value FROM json_each(?))",
    )
    .iterate(JSON.stringify([...new Set(groups.map((group) => group.printingId))])) as Iterable<{
    printing_id: string;
    rarity: string;
  }>)
    rarities.set(row.printing_id, row.rarity);
  const colors = new Map<string, Set<string>>();
  const typeLines = new Map<string, string | null>();
  for (const row of connection.sqlite
    .prepare(
      "SELECT oracle_id, face_index, facts_json FROM card_faces WHERE oracle_id IN (SELECT value FROM json_each(?))",
    )
    .iterate(JSON.stringify([...new Set(groups.map((group) => group.oracleId))])) as Iterable<{
    oracle_id: string;
    face_index: number;
    facts_json: string;
  }>) {
    if (row.face_index === 0) typeLines.set(row.oracle_id, knownTypeLine(row.facts_json));
    const face = faceColors(row.facts_json);
    if (face) colors.set(row.oracle_id, new Set([...(colors.get(row.oracle_id) ?? []), ...face]));
  }

  const tally = <K extends string>(keys: readonly K[], keyOf: (group: (typeof groups)[number]) => K) => {
    const totals = new Map(keys.map((key) => [key, { quantity: 0, cents: 0 }]));
    for (const group of groups) {
      const total = totals.get(keyOf(group))!;
      total.quantity += group.quantity;
      total.cents += (group.cents ?? 0) * group.quantity;
    }
    return Object.fromEntries(
      [...totals].map(([key, total]) => [key, { quantity: total.quantity, value: centsToAmount(total.cents) }]),
    ) as Record<K, { quantity: number; value: string }>;
  };
  const change = prices ? readCollectionWeekChange(prices.history, { lots: groups, now: prices.now }) : null;

  return {
    state: "available",
    color: tally(overviewColorKeys, (group) => overviewColor(colors.get(group.oracleId ?? ""))),
    type: tally(overviewTypeKeys, (group) => overviewType(typeLines.get(group.oracleId ?? ""))),
    rarity: tally(
      overviewRarityKeys,
      (group) => overviewRarityKeys.find((key) => key === rarities.get(group.printingId ?? "")) ?? "other",
    ),
    weekChange: change === null ? null : `${change < 0 ? "-" : ""}${centsToAmount(Math.abs(change))}`,
    registeredDecks: allBinders ? overviewRegisteredDecks(connection, binders) : [],
  };
}

function registeredDeckTitles(
  connection: DatabaseConnection,
): Array<{ deckId: string; collectionId: string; title: string }> {
  if (!hasRegisteredDeckFacet(connection.sqlite)) return [];
  return connection.sqlite
    .prepare(`
    SELECT registration.deck_id AS deckId, registration.collection_id AS collectionId, version.title AS title
    FROM registered_decks registration
    JOIN deck_heads head ON head.deck_id = registration.deck_id
    JOIN deck_versions version ON version.id = head.active_version_id
    ORDER BY registration.registered_at, registration.deck_id
  `)
    .all() as Array<{ deckId: string; collectionId: string; title: string }>;
}

function overviewRegisteredDecks(
  connection: DatabaseConnection,
  binders: ReadonlyMap<string, NamedCollectionIdentity>,
): Extract<NamedCollectionOverviewBreakdown, { state: "available" }>["registeredDecks"] {
  const decks = registeredDeckTitles(connection);
  if (decks.length === 0) return [];
  const priced = getCollectionCardGroups(
    connection,
    decks.map(({ deckId }) => registeredDeckSourceNamespace(deckId)),
  ).filter((group) => group.cents !== null);
  const origins = connection.sqlite.prepare(deckOriginSql);
  return decks.map(({ deckId, title }) => {
    const namespace = registeredDeckSourceNamespace(deckId);
    const own = priced.filter((group) => group.sourceNamespace === namespace);
    return {
      deckId,
      title,
      value: own.length ? centsToAmount(own.reduce((sum, group) => sum + group.cents! * group.quantity, 0)) : null,
      binders: (origins.all(namespace) as Array<{ sourceNamespace: string | null; quantity: number }>)
        .flatMap(({ sourceNamespace, quantity }) => {
          const binder = binders.get(sourceNamespace ?? "");
          return binder ? [{ collectionId: binder.id, displayName: binder.displayName, quantity }] : [];
        })
        .sort((left, right) => right.quantity - left.quantity || left.displayName.localeCompare(right.displayName)),
    };
  });
}

export type NamedCollectionPageResult =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "not-found" }
  | { state: "available"; page: NamedCollectionReviewPage };

function publicItem(
  scope: Extract<NamedCollectionScope, { state: "available" }>,
  item: CollectionReviewItem,
): NamedCollectionItem {
  return {
    collectionId: scope.collectionId,
    snapshotId: item.snapshotId,
    lotId: item.lotId,
    ...(item.oracleId ? { oracleId: item.oracleId } : {}),
    ...(item.printingId ? { printingId: item.printingId } : {}),
    ...(item.finish ? { finish: item.finish } : {}),
    condition: item.condition,
    ...(item.language ? { language: item.language } : {}),
    quantity: item.quantity,
    ...(item.importBatchId ? { importBatchId: item.importBatchId } : {}),
    ...(item.importRowOrdinal !== undefined ? { importRowOrdinal: item.importRowOrdinal } : {}),
    signed: item.signed,
    proxy: item.proxy,
    altered: item.altered,
    misprint: item.misprint,
    ...(item.purchasePriceAmount ? { purchasePriceAmount: item.purchasePriceAmount } : {}),
    ...(item.purchasePriceCurrency ? { purchasePriceCurrency: item.purchasePriceCurrency } : {}),
    ...(item.acquiredAt ? { acquiredAt: item.acquiredAt } : {}),
    createdAt: item.createdAt,
    cardName: item.cardName,
    ...(item.displayName ? { displayName: item.displayName } : {}),
    ...(item.setCode ? { setCode: item.setCode } : {}),
    ...(item.setName ? { setName: item.setName } : {}),
    ...(item.collectorNumber ? { collectorNumber: item.collectorNumber } : {}),
    ...(item.rarity ? { rarity: item.rarity } : {}),
    ...(item.imageUri ? { imageUri: item.imageUri } : {}),
    ...(item.imageFace !== undefined ? { imageFace: item.imageFace } : {}),
    ...(item.imageSize ? { imageSize: item.imageSize } : {}),
    comparisonPrice: item.comparisonPrice,
    ...(item.group ? { group: item.group } : {}),
  };
}

/** Scoped detail: the Main explorer page for exactly one collection source. */
export function getNamedCollectionPage(
  connection: DatabaseConnection,
  idInput: unknown,
  options: CollectionReviewOptions = {},
): NamedCollectionPageResult {
  const scope = resolveNamedCollectionScope(connection, idInput, { allowInternal: options.ownedOnly });
  if (scope.state !== "available") return scope;
  if (
    isInternalCollectionNamespace(scope.sourceNamespace) &&
    registeredSources(connection).get(scope.sourceNamespace) !== scope.collectionId
  ) {
    return { state: "not-found" };
  }

  const raw = getCollectionReviewPage(connection, scope.sourceNamespace, options);
  const presentation = getBinderPresentation(connection.sqlite, scope.collectionId);
  const cover = presentation.coverImage ? parseBinderCoverImage(presentation.coverImage) : null;
  const coverTypeLine = cover
    ? (printingFaceTypeLines(connection, [cover]).get(`${cover.printingId}:${cover.faceIndex}`) ?? null)
    : null;
  return {
    state: "available",
    page: {
      collectionId: scope.collectionId,
      displayName: scope.displayName,
      accentColor: presentation.accentColor,
      coverImage: presentation.coverImage,
      coverTypeLine,
      kind: scope.kind,
      activeSnapshotId: raw.activeSnapshotId,
      previousSnapshotId: raw.previousSnapshotId,
      totalLots: raw.totalLots,
      totalQuantity: raw.totalQuantity,
      matchingLots: raw.matchingLots,
      matchingQuantity: raw.matchingQuantity,
      currentValue: raw.currentValue,
      offset: raw.offset,
      limit: raw.limit,
      ...(raw.matchingCards !== undefined ? { matchingCards: raw.matchingCards } : {}),
      items: raw.items.map((item) => publicItem(scope, item)),
    },
  };
}

export const maxNamedCollectionSelectionLots = 20_000;

export type NamedCollectionLotsResult =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "not-found" }
  | { state: "too-many" }
  | {
      state: "available";
      collectionId: string;
      activeSnapshotId: string | null;
      lots: NamedCollectionSelectionLot[];
    };

/**
 * Every matching lot of one binder in the explorer's own sort order, for bulk
 * selection. It reuses the detail query and ignores paging and grouping; more
 * than 20,000 matches are refused instead of silently truncated.
 */
export function getNamedCollectionLots(
  connection: DatabaseConnection,
  idInput: unknown,
  options: CollectionReviewOptions = {},
): NamedCollectionLotsResult {
  const scope = resolveNamedCollectionScope(connection, idInput);
  if (scope.state !== "available") return scope;
  const raw = getCollectionReviewPage(connection, scope.sourceNamespace, {
    ...options,
    offset: 0,
    limit: 1,
    groupBy: undefined,
    allMatching: true,
  });
  if (raw.matchingLots > maxNamedCollectionSelectionLots) return { state: "too-many" };
  return {
    state: "available",
    collectionId: scope.collectionId,
    activeSnapshotId: raw.activeSnapshotId,
    lots: raw.items.map((item) => ({
      lotId: item.lotId,
      ...(item.oracleId ? { oracleId: item.oracleId } : {}),
      quantity: item.quantity,
      ...(item.finish ? { finish: item.finish } : {}),
      condition: item.condition,
      ...(item.language ? { language: item.language } : {}),
      ...(item.purchasePriceAmount ? { purchasePriceAmount: item.purchasePriceAmount } : {}),
      ...(item.purchasePriceCurrency ? { purchasePriceCurrency: item.purchasePriceCurrency } : {}),
      proxy: item.proxy,
      signed: item.signed,
      altered: item.altered,
      misprint: item.misprint,
    })),
  };
}

const candidatePageSize = 300;
// shortcut: one overlay read aggregates at most this many lots across all
// binders; page further when a collection outgrows it.
const maxCandidateLots = 3000;

function candidateBinderHasLots(connection: DatabaseConnection, namespace: string): boolean {
  return Boolean(
    connection.sqlite
      .prepare(`
        SELECT 1
        FROM collection_source_heads head
        JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
        WHERE head.source_namespace = ?
        LIMIT 1
      `)
      .get(namespace),
  );
}

/**
 * Every distinct card held by any active binder, alphabetically. A legacy store
 * without binder metadata falls back to its primary collection; a lot without
 * an identity keeps its own key instead of disappearing. The lot cap is shared
 * across binders each round so a large early binder cannot drop every later one,
 * and binders are walked in immutable collection-id order so a rename cannot
 * change which lot represents a card.
 */
export function listCollectionCandidates(connection: DatabaseConnection): CollectionCandidatesResponse {
  return inReadTransaction(connection, () => {
    const binders = hasNamedCollectionMetadata(connection)
      ? (() => {
          const resolved = resolvedNamedCollections(connection);
          assertUniqueSourceBindings(resolved);
          return resolved
            .sort((left, right) => left.identity.id.localeCompare(right.identity.id))
            .map(({ identity }) => ({ namespace: identity.sourceNamespace, offset: 0, done: false, visited: false }));
        })()
      : [{ namespace: MAIN_COLLECTION_SOURCE_NAMESPACE, offset: 0, done: false, visited: false }];
    const candidates = new Map<string, CollectionCandidate>();
    let lots = 0;
    while (lots < maxCandidateLots) {
      const active = binders.filter((binder) => !binder.done);
      if (active.length === 0) break;
      const share = Math.max(1, Math.floor((maxCandidateLots - lots) / active.length));
      for (const binder of active) {
        if (lots >= maxCandidateLots) break;
        const limit = Math.min(candidatePageSize, share, maxCandidateLots - lots);
        // Read one lookahead lot so `done` stays honest without a totals query.
        const page = getCollectionCandidatePage(connection, binder.namespace, {
          offset: binder.offset,
          limit: limit + 1,
        });
        const items = page.items.slice(0, limit);
        binder.visited = true;
        binder.offset += items.length;
        binder.done = page.items.length <= limit;
        lots += items.length;
        for (const item of items) {
          const key = item.oracleId ?? `lot:${item.lotId}`;
          const existing = candidates.get(key);
          if (!existing) {
            candidates.set(key, {
              key,
              ...(item.oracleId ? { oracleId: item.oracleId } : {}),
              cardName: item.cardName,
              ...(item.printingId ? { printingId: item.printingId } : {}),
              ...(item.finish ? { finish: item.finish } : {}),
              ...(item.imageFace !== null ? { imageFace: item.imageFace } : {}),
              ...(item.imageSize ? { imageSize: item.imageSize } : {}),
              quantity: item.quantity,
            });
          } else {
            existing.quantity += item.quantity;
            if (!existing.printingId && item.printingId) {
              existing.printingId = item.printingId;
              if (item.finish) existing.finish = item.finish;
              if (item.imageFace !== null) existing.imageFace = item.imageFace;
              if (item.imageSize) existing.imageSize = item.imageSize;
            }
          }
        }
      }
    }
    return {
      candidates: [...candidates.values()].sort(
        (left, right) =>
          left.cardName.localeCompare(right.cardName, "en", { sensitivity: "base" }) ||
          left.key.localeCompare(right.key),
      ),
      // A partially read binder already showed its next lot; an unread binder
      // may simply be empty, so probe its active snapshot before truncating.
      truncated: binders.some(
        (binder) => !binder.done && (binder.visited || candidateBinderHasLots(connection, binder.namespace)),
      ),
    };
  });
}

export type NamedCollectionLotResult =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "not-found" }
  | { state: "available"; collectionId: string; item: NamedCollectionItem };

/** Exact-lot lookup restricted to one collection; a foreign lot is not-found. */
export function getNamedCollectionLot(
  connection: DatabaseConnection,
  idInput: unknown,
  lotId: string,
): NamedCollectionLotResult {
  const scope = resolveNamedCollectionScope(connection, idInput);
  if (scope.state !== "available") return scope;

  const raw = getCollectionReviewPage(connection, scope.sourceNamespace, { lotId, limit: 1 });
  const item = raw.items[0];
  if (!item) return { state: "not-found" };
  return { state: "available", collectionId: scope.collectionId, item: publicItem(scope, item) };
}

export type NamedCollectionHistoryResult =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "not-found" }
  | ({ state: "available" } & { collectionId: string } & Omit<NamedCollectionHistoryPage, "collectionId">);

/** Scoped snapshot history for one collection; never reads another source. */
export function getNamedCollectionHistory(
  connection: DatabaseConnection,
  idInput: unknown,
  options: { offset?: number; limit?: number } = {},
): NamedCollectionHistoryResult {
  const scope = resolveNamedCollectionScope(connection, idInput);
  if (scope.state !== "available") return scope;

  const offset = Number.isSafeInteger(options.offset) && (options.offset ?? 0) >= 0 ? (options.offset ?? 0) : 0;
  const limit = Number.isSafeInteger(options.limit) ? Math.min(200, Math.max(1, options.limit ?? 50)) : 50;
  const head = connection.sqlite
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
    .get(scope.sourceNamespace) as { active_snapshot_id: string } | undefined;
  const activeSnapshotId = head?.active_snapshot_id ?? null;
  const total = connection.sqlite
    .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
    .pluck()
    .get(scope.sourceNamespace) as number;
  const rows = connection.sqlite
    .prepare(
      `SELECT id, previous_snapshot_id, operation, created_at FROM collection_snapshots
        WHERE source_namespace = ? ORDER BY julianday(created_at) DESC, rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(scope.sourceNamespace, limit, offset) as Array<{
    id: string;
    previous_snapshot_id: string | null;
    operation: string;
    created_at: string;
  }>;

  const entries: NamedCollectionHistoryEntry[] = rows.map((row) => {
    if (row.operation !== "import-replace" && row.operation !== "manual-edit") {
      throw new NamedCollectionReadIntegrityError("Named collection snapshot operation is malformed.");
    }
    return {
      snapshotId: row.id,
      previousSnapshotId: row.previous_snapshot_id,
      operation: row.operation,
      createdAt: row.created_at,
      isActive: row.id === activeSnapshotId,
    };
  });

  return { state: "available", collectionId: scope.collectionId, offset, limit, total, entries };
}

export type NamedCollectionSetProgressResult =
  | { state: "unavailable"; reason: typeof METADATA_ABSENT_REASON }
  | { state: "not-found" }
  | { state: "available"; page: NamedCollectionSetProgressPage };

/** Scoped set-completion page; owned counts come only from the selected source. */
export function getNamedCollectionSetProgressPage(
  connection: DatabaseConnection,
  idInput: unknown,
  options: CollectionSetProgressOptions = {},
): NamedCollectionSetProgressResult {
  const scope = resolveNamedCollectionScope(connection, idInput);
  if (scope.state !== "available") return scope;

  const raw = getCollectionSetProgressPage(connection, scope.sourceNamespace, options);
  return {
    state: "available",
    page: {
      collectionId: scope.collectionId,
      offset: raw.offset,
      limit: raw.limit,
      totalSets: raw.totalSets,
      sets: raw.sets.map((set) => ({
        setCode: set.setCode,
        setName: set.setName,
        releasedAt: set.releasedAt,
        totalCards: set.totalCards,
        ownedCards: set.ownedCards,
        completionPercent: set.completionPercent,
      })),
    },
  };
}
