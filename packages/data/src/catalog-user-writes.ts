import {
  parseBinderCoverImage,
  registeredDeckSourceNamespace,
  catalogReviewBindingSchema,
  deckIdSchema,
  deckVersionIdSchema,
} from "@mtg-tool/shared";

export { catalogReviewBindingSchema } from "@mtg-tool/shared";

import type { DeckDocument, DeckEntry, DeckVersion } from "@mtg-tool/shared";
import type {
  NamedCollectionCardAddResponse,
  NamedCollectionLotTransferResponse,
  NamedCollectionMergeResponse,
  NamedCollectionMergeReview,
  WishlistDocument,
} from "@mtg-tool/shared";
import { catalogLookupTables } from "./catalog-active-lookup.js";
import type { CatalogReadLease, CatalogReviewBinding } from "./catalog-read-store.js";
import { catalogReviewBinding } from "./catalog-read-store.js";
import { isCatalogReadView } from "./catalog-read-view.js";
import { runCatalogUserWrite } from "./catalog-user-write-context.js";
import type {
  CollectionImportPreview,
  CollectionImportResolution,
  CollectionImportRowProgressReporter,
} from "./collection-import-preview.js";
import {
  type ApplyCollectionImportOptions,
  type ApplyCollectionImportReport,
  type ApplyEmptyNamedCollectionOptions,
  type ApplyEmptyNamedCollectionReport,
  type ApplyNamedCollectionImportOptions,
  type ApplyNamedCollectionImportReport,
  type ApplyNamedCollectionRenameOptions,
  type ApplyNamedCollectionRenameReport,
  type ApplyNamedCollectionRestoreOptions,
  type ApplyNamedCollectionRestoreReport,
  type ApplyNamedCollectionRetirementOptions,
  type ApplyNamedCollectionRetirementReport,
  applyManualHoldingChange,
  type LotCorrectionOptions,
  type LotCorrectionReport,
  type ManualHoldingChangeOptions,
  prepareCollectionImportForCatalogWrite,
  prepareEmptyNamedCollectionForCatalogWrite,
  prepareNamedCollectionImportForCatalogWrite,
  prepareNamedCollectionImportForCatalogWriteProgressive,
  prepareNamedCollectionLotCorrectionForCatalogWrite,
  prepareNamedCollectionRenameForCatalogWrite,
  prepareNamedCollectionRestoreForCatalogWrite,
  prepareNamedCollectionRetirementForCatalogWrite,
  undoCollectionSource,
  validateManualHolding,
  undoCollectionSourceInTransaction,
} from "./collection-store.js";
import {
  applyNamedCollectionLotBulk,
  type NamedCollectionLotBulkOptions,
  reviewBulkLotEditIdentities,
} from "./named-collection-lot-bulk-store.js";
import {
  type InstallCommanderRulesProfileInput,
  installCommanderRulesProfile,
  prepareCommanderRulesProfileInstallation,
} from "./commander-rules-profile-store.js";
import type { DatabaseConnection } from "./database.js";
import { type TradeChange, writeTrade } from "./trades-store.js";
import {
  appendDeckVersion,
  createDeck,
  type DeckPresentationSave,
  deleteDeck,
  getDeckVersion,
  saveDeckPresentation,
} from "./deck-store.js";
import {
  type ApplyNamedCollectionDeletionOptions,
  prepareNamedCollectionDeletionForCatalogWrite,
} from "./named-collection-deletion-store.js";
import {
  type ApplyNamedCollectionLotMergeOptions,
  type NamedCollectionLotMergeResult,
  prepareNamedCollectionLotMergeForCatalogWrite,
} from "./named-collection-lot-merge-store.js";
import {
  type ApplyNamedCollectionLotPriceResetOptions,
  type NamedCollectionLotPriceResetResult,
  prepareNamedCollectionLotPriceResetForCatalogWrite,
} from "./named-collection-lot-price-reset-store.js";
import {
  type NamedCollectionCardAddOptions,
  type NamedCollectionLotTransferOptions,
  prepareNamedCollectionCardAddForCatalogWrite,
  prepareNamedCollectionLotTransferForCatalogWrite,
} from "./named-collection-lot-transfer-store.js";
import { prepareNamedCollectionMergeForCatalogWrite, mergeBinder } from "./named-collection-merge-store.js";
import { namedCollectionRetirementFacetState } from "./named-collection-schema.js";
import { switchableCopies } from "./registered-deck-document.js";
import {
  applyRegisteredDeckRegistration,
  type PlanRegisteredDeckInput,
  planRegisteredDeckRegistration,
} from "./registered-deck-registration.js";
import { readDeckOwnedCopies, type RegisteredDeckSummary } from "./registered-deck-read.js";
import {
  type DisassembleRegisteredDeckInput,
  disassembleRegisteredDeck,
  type DisassembleRegisteredDeckReport,
} from "./registered-deck-store.js";
import {
  editedWishlistItem,
  requireWishlist,
  requireWishlistItem,
  type WishlistChange,
  writeWishlist,
} from "./wishlist-store.js";

export class CatalogUserWriteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 503,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CatalogUserWriteError";
  }
}
export function requireCatalogReview(input: unknown, lease: CatalogReadLease): CatalogReviewBinding {
  const parsed = catalogReviewBindingSchema.safeParse(input);
  if (!parsed.success)
    throw new CatalogUserWriteError("A complete catalog review binding is required; preview again", 400);
  const current = catalogReviewBinding(lease);
  if (Object.entries(current).some(([key, value]) => parsed.data[key as keyof CatalogReviewBinding] !== value)) {
    throw new CatalogUserWriteError("Catalog or user state changed after preview; review again", 409);
  }
  return parsed.data;
}
export interface CatalogRegistryRows {
  oracles: string[];
  printings: {
    printing_id: string;
    oracle_id: string | null;
    oracle_id_state: string;
    oracle_id_reason: string | null;
  }[];
  finishes: { printing_id: string; finish: string }[];
  images: { printing_id: string; face_index: number }[];
  sources?: {
    source_snapshot_id: string;
    provider: string;
    feed: string;
    provider_updated_at: string | null;
    provider_updated_state: string;
    provider_updated_reason: string | null;
    retrieved_at: string;
    content_sha256: string;
    source_schema: string;
  }[];
}
export interface CatalogUserWritePlan<T> {
  registry: CatalogRegistryRows;
  /** Synchronous; invoked only inside the controlled IMMEDIATE transaction. */
  apply(user: DatabaseConnection): T;
}
export interface CatalogWriteStore {
  apply<T>(lease: CatalogReadLease, plan: CatalogUserWritePlan<T>): Promise<T>;
}
const preparedDeckWrites = new WeakMap<object, DatabaseConnection>();
const preparedDeckDeletes = new WeakMap<object, { catalog: DatabaseConnection; collectionId?: string }>();
const preparedCollectionWrites = new WeakMap<object, DatabaseConnection>();
const preparedNamedCollectionLifecycleWrites = new WeakMap<object, DatabaseConnection>();
const preparedBinderCoverWrites = new WeakMap<
  object,
  { catalog: DatabaseConnection; state: { coverChanged: boolean } }
>();
const preparedNamedCollectionDeletionWrites = new WeakMap<
  object,
  { catalog: DatabaseConnection; collectionId: string }
>();
const preparedNamedCollectionMergeWrites = new WeakMap<object, { catalog: DatabaseConnection; sourceId: string }>();
export function isPreparedDeckDeleteUserWrite(plan: object, catalog: DatabaseConnection): boolean {
  return preparedDeckDeletes.get(plan)?.catalog === catalog;
}
export function preparedDeckDeletionCollectionId(plan: object, catalog: DatabaseConnection): string | undefined {
  const prepared = preparedDeckDeletes.get(plan);
  return prepared?.catalog === catalog ? prepared.collectionId : undefined;
}
/** Identity, not caller-supplied flags, authorizes the bounded deck dependency handoff. */
export function isPreparedDeckUserWrite(plan: object, catalog: DatabaseConnection): boolean {
  return preparedDeckWrites.get(plan) === catalog;
}
/** Only the immutable import closure bound to this exact verified lease can reuse reference evidence. */
export function isPreparedCollectionUserWrite(plan: object, catalog: DatabaseConnection): boolean {
  return preparedCollectionWrites.get(plan) === catalog;
}
/**
 * Internal production-writer capability: only the frozen Core retire/restore
 * closures may change retirement state. A copied plan or a different catalog
 * connection is not branded.
 */
export function isPreparedNamedCollectionLifecycleUserWrite(plan: object, catalog: DatabaseConnection): boolean {
  return preparedNamedCollectionLifecycleWrites.get(plan) === catalog;
}
/** True after a prepared collection write actually changed its binder cover. */
export function isPreparedBinderCoverUserWrite(plan: object, catalog: DatabaseConnection): boolean {
  const prepared = preparedBinderCoverWrites.get(plan);
  return prepared?.catalog === catalog && prepared.state.coverChanged;
}
/**
 * Internal production-writer capability: only the frozen Core binder-deletion
 * closure may remove a facet collection identity and its active head.
 */
export function isPreparedNamedCollectionDeletionUserWrite(plan: object, catalog: DatabaseConnection): boolean {
  return preparedNamedCollectionDeletionId(plan, catalog) !== undefined;
}

export function preparedNamedCollectionDeletionId(plan: object, catalog: DatabaseConnection): string | undefined {
  const prepared = preparedNamedCollectionDeletionWrites.get(plan);
  return prepared?.catalog === catalog ? prepared.collectionId : undefined;
}

export function preparedNamedCollectionMergeSourceId(plan: object, catalog: DatabaseConnection): string | undefined {
  const prepared = preparedNamedCollectionMergeWrites.get(plan);
  return prepared?.catalog === catalog ? prepared.sourceId : undefined;
}
function registryFor(
  catalog: DatabaseConnection,
  refs: { oracleId?: string; printingId?: string; finish?: string }[],
  artwork: boolean,
): CatalogRegistryRows {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly)
    throw new Error("Expected a verified readonly catalog lease");
  const registry: CatalogRegistryRows = { oracles: [], printings: [], finishes: [], images: [] };
  // One prepared statement per SQL text for the whole pass, not one per row.
  const prepared = new Map<string, { get(...params: unknown[]): unknown }>();
  const prepare = (sql: string) => {
    let statement = prepared.get(sql);
    if (!statement) prepared.set(sql, (statement = catalog.sqlite.prepare<unknown[]>(sql)));
    return statement;
  };
  for (const ref of refs) {
    if (ref.oracleId) {
      if (!prepare("SELECT 1 FROM oracle_cards WHERE oracle_id=?").get(ref.oracleId))
        throw new Error("Unknown Oracle identity");
      registry.oracles.push(ref.oracleId);
    }
    if (!ref.printingId) continue;
    let printing: CatalogRegistryRows["printings"][number] | undefined;
    for (const table of catalogLookupTables(catalog, "printings")) {
      printing = prepare(
        `SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM ${table} WHERE printing_id=?`,
      ).get(ref.printingId) as CatalogRegistryRows["printings"][number] | undefined;
      if (printing) break;
    }
    if (!printing || (ref.oracleId && printing.oracle_id !== ref.oracleId))
      throw new Error("Printing does not match Oracle identity");
    registry.printings.push(printing);
    if (printing.oracle_id) registry.oracles.push(printing.oracle_id);
    if (ref.finish) {
      let hasFinish = false;
      for (const table of catalogLookupTables(catalog, "printing_finishes"))
        if (prepare(`SELECT 1 FROM ${table} WHERE printing_id=? AND finish=?`).get(ref.printingId, ref.finish)) {
          hasFinish = true;
          break;
        }
      if (!hasFinish) throw new Error("Finish is unavailable for this printing");
      registry.finishes.push({ printing_id: ref.printingId, finish: ref.finish });
    }
    if (artwork) {
      const image = prepare(
        "SELECT printing_id,face_index FROM printing_images WHERE printing_id=? AND normal_uri_state='known' AND normal_uri IS NOT NULL ORDER BY CASE WHEN face_index=-1 THEN 0 ELSE face_index+1 END LIMIT 1",
      ).get(ref.printingId) as CatalogRegistryRows["images"][number] | undefined;
      if (image) registry.images.push(image);
    }
  }
  registry.oracles = [...new Set(registry.oracles)];
  registry.printings = [...new Map(registry.printings.map((row) => [JSON.stringify(row), row])).values()];
  registry.finishes = [...new Map(registry.finishes.map((row) => [JSON.stringify(row), row])).values()];
  registry.images = [...new Map(registry.images.map((row) => [JSON.stringify(row), row])).values()];
  return registry;
}
/**
 * A binder cover is a catalog image reference: wherever the verified reader
 * already carries the exact face, the guarded writer must register its printing
 * and face like deck artwork, or an upgraded store's presentation insert fails
 * its image foreign key. A face only in the user store already resolves.
 */
function binderPresentationRegistry(
  catalog: DatabaseConnection,
  coverImage: string | null | undefined,
): CatalogRegistryRows {
  const cover = coverImage == null ? null : parseBinderCoverImage(coverImage);
  if (
    !cover ||
    !catalog.sqlite
      .prepare("SELECT 1 FROM printing_images WHERE printing_id=? AND face_index=?")
      .get(cover.printingId, cover.faceIndex)
  )
    return registryFor(catalog, [], false);
  const registry = registryFor(catalog, [{ printingId: cover.printingId }], false);
  registry.images.push({ printing_id: cover.printingId, face_index: cover.faceIndex });
  return registry;
}

export function prepareCollectionUserWrite(
  catalog: DatabaseConnection,
  input: string,
  options: ApplyCollectionImportOptions,
): CatalogUserWritePlan<ApplyCollectionImportReport> & { readonly contentSha256: string } {
  const prepared = prepareCollectionImportForCatalogWrite(catalog, input, options);
  const preview = prepared.preview;
  const registry = registryFor(
    catalog,
    preview.rows.flatMap((row) =>
      row.resolution?.state === "matched"
        ? [
            {
              ...(row.resolution.oracleId.state === "known" ? { oracleId: row.resolution.oracleId.value } : {}),
              printingId: row.resolution.printingId,
              finish: row.value?.finish ?? row.resolution.lotDefaults?.finish ?? undefined,
            },
          ]
        : [],
    ),
    false,
  );
  // Resolution and cloned options are immutable. Freeze every exposed registry row and
  // the callback so callers cannot extend the dependencies proved by this plan.
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    contentSha256: preview.contentSha256,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}
export function prepareNamedCollectionImportUserWrite(
  catalog: DatabaseConnection,
  input: string,
  options: ApplyNamedCollectionImportOptions,
  resolutions?: Map<string, CollectionImportResolution>,
): CatalogUserWritePlan<ApplyNamedCollectionImportReport> & { readonly contentSha256: string } {
  return sealNamedCollectionImportPlan(
    catalog,
    prepareNamedCollectionImportForCatalogWrite(catalog, input, options, resolutions),
  );
}

/** Yielding counterpart for the apply route; the sealed plan and guards are identical. */
export async function prepareNamedCollectionImportUserWriteProgressive(
  catalog: DatabaseConnection,
  input: string,
  options: ApplyNamedCollectionImportOptions,
  resolutions?: Map<string, CollectionImportResolution>,
  onProgress?: CollectionImportRowProgressReporter,
  reviewedPreview?: CollectionImportPreview,
): Promise<CatalogUserWritePlan<ApplyNamedCollectionImportReport> & { readonly contentSha256: string }> {
  return sealNamedCollectionImportPlan(
    catalog,
    await prepareNamedCollectionImportForCatalogWriteProgressive(
      catalog,
      input,
      options,
      resolutions,
      onProgress,
      reviewedPreview,
    ),
  );
}

function sealNamedCollectionImportPlan(
  catalog: DatabaseConnection,
  prepared: ReturnType<typeof prepareNamedCollectionImportForCatalogWrite>,
): CatalogUserWritePlan<ApplyNamedCollectionImportReport> & { readonly contentSha256: string } {
  const preview = prepared.preview;
  const registry = registryFor(
    catalog,
    preview.rows.flatMap((row) =>
      row.resolution?.state === "matched"
        ? [
            {
              ...(row.resolution.oracleId.state === "known" ? { oracleId: row.resolution.oracleId.value } : {}),
              printingId: row.resolution.printingId,
              finish: row.value?.finish ?? row.resolution.lotDefaults?.finish ?? undefined,
            },
          ]
        : [],
    ),
    false,
  );
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    contentSha256: preview.contentSha256,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}
export function prepareNamedCollectionRenameUserWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionRenameOptions,
): CatalogUserWritePlan<ApplyNamedCollectionRenameReport> {
  const prepared = prepareNamedCollectionRenameForCatalogWrite(catalog, options);
  const registry = binderPresentationRegistry(catalog, prepared.options.coverImage);
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  // A presentation change adds at most the cover's catalog image reference;
  // the sealed closure reuses the collection-write preparation, final-state
  // and lease verification.
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  preparedBinderCoverWrites.set(plan, { catalog, state: prepared.coverState });
  return plan;
}
export function prepareEmptyNamedCollectionUserWrite(
  catalog: DatabaseConnection,
  options: ApplyEmptyNamedCollectionOptions,
): CatalogUserWritePlan<ApplyEmptyNamedCollectionReport> {
  const prepared = prepareEmptyNamedCollectionForCatalogWrite(catalog, options);
  const registry = binderPresentationRegistry(catalog, prepared.options.coverImage);
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  preparedBinderCoverWrites.set(plan, { catalog, state: prepared.coverState });
  return plan;
}
export function prepareNamedCollectionRetirementUserWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionRetirementOptions,
): CatalogUserWritePlan<ApplyNamedCollectionRetirementReport> {
  const prepared = prepareNamedCollectionRetirementForCatalogWrite(catalog, options);
  const registry = registryFor(catalog, [], false);
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  // Metadata-only lifecycle change with no catalog dependencies. The sealed
  // closure reuses the collection preparation and exact user-write context.
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  preparedNamedCollectionLifecycleWrites.set(plan, catalog);
  return plan;
}

export function prepareNamedCollectionDeletionUserWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionDeletionOptions,
): CatalogUserWritePlan<ApplyNamedCollectionRetirementReport> {
  const prepared = prepareNamedCollectionDeletionForCatalogWrite(catalog, options);
  const registry = registryFor(catalog, [], false);
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedNamedCollectionDeletionWrites.set(plan, { catalog, collectionId: prepared.options.collectionId });
  // The retirement facet owns the retired_at CAS; a registered-deck facet only
  // removes identity.
  if (namedCollectionRetirementFacetState(catalog.sqlite) === "exact")
    preparedNamedCollectionLifecycleWrites.set(plan, catalog);
  return plan;
}

export function prepareNamedCollectionLotMergeUserWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionLotMergeOptions,
): CatalogUserWritePlan<NamedCollectionLotMergeResult> {
  const prepared = prepareNamedCollectionLotMergeForCatalogWrite(catalog, options);
  const registry = registryFor(catalog, [], false);
  for (const rows of Object.values(registry)) Object.freeze(rows);
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}

export function prepareNamedCollectionLotPriceResetUserWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionLotPriceResetOptions,
): CatalogUserWritePlan<NamedCollectionLotPriceResetResult> {
  const prepared = prepareNamedCollectionLotPriceResetForCatalogWrite(catalog, options);
  const registry = registryFor(catalog, [], false);
  for (const rows of Object.values(registry)) Object.freeze(rows);
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}

export function prepareNamedCollectionLotBulkUserWrite(
  catalog: DatabaseConnection,
  options: NamedCollectionLotBulkOptions,
) {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly)
    throw new Error("Expected a verified readonly catalog lease");
  const input = structuredClone(options);
  const registry = registryFor(catalog, reviewBulkLotEditIdentities(catalog, input), false);
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) =>
      runCatalogUserWrite(user, catalog, () => applyNamedCollectionLotBulk(user, input)),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}

export function prepareNamedCollectionLotTransferUserWrite(
  catalog: DatabaseConnection,
  options: NamedCollectionLotTransferOptions,
): CatalogUserWritePlan<NamedCollectionLotTransferResponse> {
  const prepared = prepareNamedCollectionLotTransferForCatalogWrite(catalog, options);
  const registry = registryFor(catalog, [], false);
  for (const rows of Object.values(registry)) Object.freeze(rows);
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}

export function prepareNamedCollectionCardAddUserWrite(
  catalog: DatabaseConnection,
  options: NamedCollectionCardAddOptions,
): CatalogUserWritePlan<NamedCollectionCardAddResponse> {
  const prepared = prepareNamedCollectionCardAddForCatalogWrite(catalog, options);
  const registry = registryFor(
    catalog,
    [{ printingId: prepared.options.printingId, finish: prepared.options.finish }],
    false,
  );
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}

export function prepareNamedCollectionLotCorrectionUserWrite(
  catalog: DatabaseConnection,
  options: LotCorrectionOptions,
): CatalogUserWritePlan<LotCorrectionReport> {
  const prepared = prepareNamedCollectionLotCorrectionForCatalogWrite(catalog, options);
  const registry = registryFor(
    catalog,
    [{ printingId: prepared.options.printingId, finish: prepared.options.finish }],
    false,
  );
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}

export function prepareNamedCollectionMergeUserWrite(
  catalog: DatabaseConnection,
  options: NamedCollectionMergeReview & { timestamp: string },
): CatalogUserWritePlan<NamedCollectionMergeResponse> {
  const prepared = prepareNamedCollectionMergeForCatalogWrite(catalog, options);
  const registry = registryFor(catalog, [], false);
  for (const rows of Object.values(registry)) Object.freeze(rows);
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedNamedCollectionMergeWrites.set(plan, { catalog, sourceId: prepared.reviewed.sourceId });
  return plan;
}

export function prepareNamedCollectionRestoreUserWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionRestoreOptions,
): CatalogUserWritePlan<ApplyNamedCollectionRestoreReport> {
  const prepared = prepareNamedCollectionRestoreForCatalogWrite(catalog, options);
  const registry = registryFor(catalog, [], false);
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => prepared.apply(user)),
  });
  preparedCollectionWrites.set(plan, catalog);
  preparedNamedCollectionLifecycleWrites.set(plan, catalog);
  return plan;
}

/** The catalog identities a deck list needs registered before it can be stored. */
function entryRefs(entries: readonly DeckEntry[]) {
  return entries.flatMap((entry) =>
    entry.identity.state === "known"
      ? [
          {
            oracleId: entry.identity.oracleId,
            ...(entry.printing.state === "printing"
              ? {
                  printingId: entry.printing.printingId,
                  ...(entry.printing.finish.state === "exact" ? { finish: entry.printing.finish.value } : {}),
                }
              : {}),
          },
        ]
      : [],
  );
}

function frozenRegistry(registry: CatalogRegistryRows): CatalogRegistryRows {
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  return Object.freeze(registry);
}

export function prepareDeckUserWrite(
  catalog: DatabaseConnection,
  input: DeckDocument,
  expectedActiveVersionId?: DeckVersion["versionId"],
): CatalogUserWritePlan<DeckDocument> {
  const document = structuredClone(input);
  const registry = frozenRegistry(registryFor(catalog, entryRefs(document.version.entries), true));
  // The document lives only in this closure. Neither registry mutation nor callback
  // replacement may extend the authority of a core-prepared plan.
  const plan: CatalogUserWritePlan<DeckDocument> = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) =>
      runCatalogUserWrite(user, catalog, () =>
        expectedActiveVersionId
          ? appendDeckVersion(user, document, expectedActiveVersionId)
          : createDeck(user, document),
      ),
  });
  preparedDeckWrites.set(plan, catalog);
  return plan;
}

export function prepareRegisteredDeckDisassembleUserWrite(
  catalog: DatabaseConnection,
  input: DisassembleRegisteredDeckInput,
): CatalogUserWritePlan<DisassembleRegisteredDeckReport> {
  const intent = structuredClone(input);
  const registry = Object.freeze({
    oracles: Object.freeze([]),
    printings: Object.freeze([]),
    finishes: Object.freeze([]),
    images: Object.freeze([]),
  }) as unknown as CatalogRegistryRows;
  // The data function re-reads the registration, owned copies and destination
  // head inside the one write transaction; no ledger state is bound or written.
  const plan: CatalogUserWritePlan<DisassembleRegisteredDeckReport> = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) =>
      runCatalogUserWrite(user, catalog, () => disassembleRegisteredDeck(user, intent)),
  });
  preparedDeckWrites.set(plan, catalog);
  return plan;
}

/** Build/Update over the copy model: the plan is re-derived in the write transaction. */
export function prepareRegisteredDeckRegistrationUserWrite(
  catalog: DatabaseConnection,
  input: PlanRegisteredDeckInput,
): CatalogUserWritePlan<RegisteredDeckSummary> & { fingerprint: string } {
  const intent = structuredClone(input);
  const { plan: reviewed, selections } = planRegisteredDeckRegistration(catalog, intent);
  // Apply rewrites the list to show the deck's copies, so the registry must hold
  // the current list and every copy the deck holds or is about to take.
  const version = getDeckVersion(
    catalog,
    deckIdSchema.parse(intent.deckId),
    deckVersionIdSchema.parse(intent.versionId),
  );
  const held = readDeckOwnedCopies(catalog, intent.deckId);
  const taken = catalog.sqlite
    .prepare(`
      SELECT printing_id AS printingId, finish, quantity FROM inventory_lots
      WHERE id IN (SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify(selections.flatMap((source) => source.lots.map((lot) => lot.lotId)))) as Array<{
    printingId: string | null;
    finish: string | null;
    quantity: number;
  }>;
  const registry = frozenRegistry(
    registryFor(
      catalog,
      [...entryRefs(version?.version.entries ?? []), ...switchableCopies(catalog, [...held, ...taken])],
      true,
    ),
  );
  const plan: CatalogUserWritePlan<RegisteredDeckSummary> & { fingerprint: string } = Object.freeze({
    registry,
    fingerprint: reviewed.fingerprint,
    apply: (user: DatabaseConnection) =>
      runCatalogUserWrite(user, catalog, () => applyRegisteredDeckRegistration(user, intent, reviewed.fingerprint))
        .registration,
  });
  preparedDeckWrites.set(plan, catalog);
  return plan;
}

export function prepareDeckDeleteUserWrite(
  catalog: DatabaseConnection,
  deckId: DeckDocument["deckId"],
  expected: DeckVersion["versionId"],
): CatalogUserWritePlan<boolean> {
  const registry = registryFor(catalog, [], false);
  for (const rows of Object.values(registry)) Object.freeze(rows);
  Object.freeze(registry);
  // Deletion only removes core-owned references. Its immutable closure cannot
  // introduce a dependency absent from the validated predecessor.
  const plan: CatalogUserWritePlan<boolean> = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => deleteDeck(user, deckId, expected)),
  });
  preparedDeckWrites.set(plan, catalog);
  const collectionId = catalog.sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registered_decks'")
    .get()
    ? (catalog.sqlite
        .prepare("SELECT id FROM named_collections WHERE source_namespace=?")
        .pluck()
        .get(registeredDeckSourceNamespace(deckId)) as string | undefined)
    : undefined;
  preparedDeckDeletes.set(plan, { catalog, collectionId });
  return plan;
}
export function prepareDeckPresentationUserWrite(
  catalog: DatabaseConnection,
  input: DeckPresentationSave,
): CatalogUserWritePlan<ReturnType<typeof saveDeckPresentation>> {
  input = structuredClone(input);
  const registry = registryFor(catalog, input.artwork ? [{ printingId: input.artwork.printingId }] : [], false);
  if (input.artwork) {
    if (
      !catalog.sqlite
        .prepare(
          "SELECT 1 FROM printing_images WHERE printing_id=? AND face_index=? AND normal_uri_state='known' AND normal_uri IS NOT NULL",
        )
        .get(input.artwork.printingId, input.artwork.faceIndex)
    )
      throw new Error("Artwork face is not available for this printing.");
    registry.images.push({ printing_id: input.artwork.printingId, face_index: input.artwork.faceIndex });
  }
  // Only this immutable, lease-bound closure can reuse checked deck dependencies.
  // It renames the existing document or changes its validated exact artwork.
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan: CatalogUserWritePlan<ReturnType<typeof saveDeckPresentation>> = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => saveDeckPresentation(user, input)),
  });
  preparedDeckWrites.set(plan, catalog);
  return plan;
}
export function prepareManualHoldingUserWrite(
  catalog: DatabaseConnection,
  options: ManualHoldingChangeOptions,
): CatalogUserWritePlan<ReturnType<typeof applyManualHoldingChange>> {
  options = structuredClone(options);
  if (options.expectedActiveSnapshotId === undefined)
    throw new Error("Expected active collection snapshot is required (null for a new source).");
  const holding = options.change.type === "remove" ? undefined : validateManualHolding(catalog, options.change.holding);
  const registry = registryFor(catalog, holding ? [holding] : [], false);
  return {
    registry,
    apply: (user) => runCatalogUserWrite(user, catalog, () => applyManualHoldingChange(user, options)),
  };
}
export function prepareCollectionUndoUserWrite(
  catalog: DatabaseConnection,
  sourceNamespace: string,
  options: { expectedActiveSnapshotId: string; undoneAt?: string },
): CatalogUserWritePlan<ReturnType<typeof undoCollectionSource>> {
  options = structuredClone(options);
  if (!options.expectedActiveSnapshotId) throw new Error("Expected active collection snapshot is required.");
  return {
    registry: registryFor(catalog, [], false),
    apply: (user) => runCatalogUserWrite(user, catalog, () => undoCollectionSource(user, sourceNamespace, options)),
  };
}
export function preparePairedCollectionUndoUserWrite(
  catalog: DatabaseConnection,
  first: { collectionId: string; expectedActiveSnapshotId: string },
  second: { collectionId: string; expectedActiveSnapshotId: string },
  undoneAt: string,
): CatalogUserWritePlan<ReturnType<typeof undoCollectionSource>> {
  const guards = structuredClone([first, second]);
  return {
    registry: registryFor(catalog, [], false),
    apply: (user) =>
      runCatalogUserWrite(user, catalog, () =>
        user.sqlite
          .transaction(() => {
            const [source, target] = guards.map(({ collectionId, expectedActiveSnapshotId }) => {
              const binder = mergeBinder(user, collectionId);
              return { sourceNamespace: binder.sourceNamespace, expectedActiveSnapshotId, undoneAt };
            });
            const result = undoCollectionSourceInTransaction(user, source!.sourceNamespace, source!);
            undoCollectionSourceInTransaction(user, target!.sourceNamespace, target!);
            return result;
          })
          .immediate(),
      ),
  };
}

export function prepareRulesProfileUserWrite(
  catalog: DatabaseConnection,
  input: InstallCommanderRulesProfileInput,
): CatalogUserWritePlan<ReturnType<typeof installCommanderRulesProfile>> {
  input = structuredClone(input);
  input.installedAt ??= new Date().toISOString();
  const { installed, snapshot } = prepareCommanderRulesProfileInstallation(catalog, input);
  const registry = registryFor(catalog, [...installed.bannedCards, ...installed.conditionalRestrictions], false);
  const { id, status: _status, ...source } = snapshot;
  registry.sources = [{ source_snapshot_id: id, ...source }];
  const freeze = (value: unknown): void => {
    if (value && (typeof value === "object" || typeof value === "function") && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
  };
  freeze(input);
  freeze(registry);
  const plan = {
    registry,
    apply: (user: DatabaseConnection) =>
      runCatalogUserWrite(user, catalog, () => installCommanderRulesProfile(user, input)),
  };
  freeze(plan);
  return plan;
}
/**
 * One reviewed wishlist change in the split store. It is checked here, on the verified reader, against the revision
 * the screen showed, and again by the writer inside its transaction. Only the added or edited entry, or the new cover,
 * names catalog identities, so only those are proven in the registry. A wishlist write is a collection-class write:
 * it may add identity rows and never touches allocations.
 */
export function prepareWishlistUserWrite(
  catalog: DatabaseConnection,
  input: WishlistChange,
  now: string,
): CatalogUserWritePlan<WishlistDocument | undefined> {
  const change = Object.freeze(structuredClone(input));
  const list = change.type === "create" ? undefined : requireWishlist(catalog, change);
  let registry: CatalogRegistryRows;
  if (change.type === "create" || change.type === "update")
    registry = binderPresentationRegistry(catalog, change.coverImage);
  else {
    const entry =
      change.type === "add-item"
        ? change
        : change.type === "got-item"
          ? {
              ...requireWishlistItem(list!, change.itemId),
              printingId: change.printingId,
              finish: change.finish,
            }
          : change.type === "edit-item" && (change.printingId !== undefined || change.finish !== undefined)
            ? editedWishlistItem(requireWishlistItem(list!, change.itemId), change)
            : undefined;
    registry = registryFor(
      catalog,
      entry
        ? [
            {
              oracleId: entry.oracleId,
              printingId: entry.printingId ?? undefined,
              finish: entry.finish ?? undefined,
            },
          ]
        : [],
      false,
    );
  }
  for (const rows of Object.values(registry)) {
    for (const row of rows) if (typeof row === "object") Object.freeze(row);
    Object.freeze(rows);
  }
  Object.freeze(registry);
  const plan: CatalogUserWritePlan<WishlistDocument | undefined> = Object.freeze({
    registry,
    apply: (user: DatabaseConnection) => runCatalogUserWrite(user, catalog, () => writeWishlist(user, change, now)),
  });
  preparedCollectionWrites.set(plan, catalog);
  // Create, cover changes and deletion can all change which saved art the reader keeps open.
  if (change.type === "delete" || ("coverImage" in change && change.coverImage !== undefined))
    preparedBinderCoverWrites.set(plan, { catalog, state: { coverChanged: true } });
  return plan;
}

export function prepareTradeUserWrite(catalog: DatabaseConnection, input: TradeChange, now: string) {
  const change = structuredClone(input);
  const registry = { oracles: [], printings: [], finishes: [], images: [] };
  for (const rows of Object.values(registry)) Object.freeze(rows);
  const plan = Object.freeze({
    registry: Object.freeze(registry),
    apply: (user: DatabaseConnection) => writeTrade(user, change, now),
  });
  preparedCollectionWrites.set(plan, catalog);
  return plan;
}
