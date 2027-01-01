import { randomUUID } from "node:crypto";
import {
  type NamedCollectionCardAddRequest,
  type NamedCollectionCardAddResponse,
  type NamedCollectionLotTransferRequest,
  type NamedCollectionLotTransferResponse,
  namedCollectionCardAddRequestSchema,
  namedCollectionCardAddResponseSchema,
  namedCollectionIdSchema,
  namedCollectionLotTransferRequestSchema,
  namedCollectionLotTransferResponseSchema,
  timestampSchema,
  uuidSchema,
} from "@mtg-tool/shared";
import { catalogLookupTables } from "./catalog-active-lookup.js";
import { isCatalogReadView } from "./catalog-read-view.js";
import { catalogForUserWrite, isCatalogUserWrite } from "./catalog-user-write-context.js";
import {
  CollectionStoreError,
  insertManualLot,
  type ManualHoldingInput,
  validateManualHolding,
} from "./collection-store.js";
import type { DatabaseConnection } from "./database.js";
import { lotCardSql } from "./lot-card-identity.js";
import {
  type InventoryLotMarks,
  lotMarksSql,
  lotMergedProxyStateSql,
  lotProxyStatus,
  lotSourceRowJsonSql,
} from "./lot-proxy-status.js";
import {
  MAXIMUM_MERGED_QUANTITY,
  normalizeAcquiredAt,
  normalizedProxy,
  normalizePurchaseAmount,
} from "./named-collection-lot-merge-store.js";
import { assertMergeSupported, mergeBinder } from "./named-collection-merge-store.js";
import { insertSnapshot, prepareCopyLotFacts, setSourceHead } from "./registered-deck-store.js";

export type NamedCollectionLotTransferOptions = NamedCollectionLotTransferRequest & {
  collectionId: string;
  lotId: string;
  changedAt: string;
};

interface LotRow extends InventoryLotMarks {
  lotId: string;
  quantity: number;
  sourceNamespace: string;
  oracleId: string | null;
  printingId: string | null;
  finish: string | null;
  condition: string;
  language: string | null;
  purchasePriceAmount: string | null;
  purchasePriceCurrency: string | null;
  acquiredAt: string | null;
  mergedProxyState: string | null;
  rawValuesJson: string | null;
}

/** Every fact two stacks must share, proxy state and marks as the app shows them. */
type BinderCopyFacts = Omit<LotRow, "lotId" | "quantity" | "sourceNamespace">;

export function lotRows(
  connection: DatabaseConnection,
  snapshotId: string,
  filter?: { where: "lot.id" | "lot.printing_id"; value: string | null },
): LotRow[] {
  return connection.sqlite
    .prepare(`
      SELECT lot.id AS lotId, lot.quantity, lot.source_namespace AS sourceNamespace, ${lotCardSql("lot", connection.sqlite)} AS oracleId,
        lot.printing_id AS printingId, lot.finish, lot.condition, lot.language,
        lot.purchase_price_amount AS purchasePriceAmount, lot.purchase_price_currency AS purchasePriceCurrency,
        lot.acquired_at AS acquiredAt, ${lotMergedProxyStateSql("lot", connection.sqlite)} AS mergedProxyState,
        ${lotSourceRowJsonSql("lot")} AS rawValuesJson, ${lotMarksSql("lot", connection.sqlite)}
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE member.snapshot_id = ? ${filter ? `AND ${filter.where} = ?` : ""}
      ORDER BY lot.id
    `)
    .all(snapshotId, ...(filter ? [filter.value] : [])) as LotRow[];
}

export function factsKey(facts: BinderCopyFacts): string {
  return JSON.stringify([
    facts.oracleId,
    facts.printingId,
    facts.finish,
    facts.condition,
    facts.language,
    normalizePurchaseAmount(facts.purchasePriceAmount),
    facts.purchasePriceCurrency,
    normalizeAcquiredAt(facts.acquiredAt),
    normalizedProxy(lotProxyStatus(facts.rawValuesJson, facts.mergedProxyState)),
    facts.signed,
    facts.altered,
    facts.misprint,
  ]);
}

export function openBinder(connection: DatabaseConnection, collectionId: string, expectedActiveSnapshotId: string) {
  const binder = mergeBinder(connection, collectionId);
  if (binder.activeSnapshotId !== expectedActiveSnapshotId)
    throw new CollectionStoreError("The binder changed since it was read.", "stale-source-head");
  return binder;
}

/** The binder's next snapshot: every lot but `withoutLotId`, plus an optional new lot. */
function replaceLot(
  connection: DatabaseConnection,
  binder: { sourceNamespace: string; activeSnapshotId: string },
  withoutLotId: string | null,
  newLotId: string | null,
  changedAt: string,
): string {
  const snapshotId = insertSnapshot(connection, binder.sourceNamespace, binder.activeSnapshotId, changedAt);
  connection.sqlite
    .prepare(`
      INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
      SELECT ?, inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ? AND inventory_lot_id IS NOT ?
    `)
    .run(snapshotId, binder.activeSnapshotId, withoutLotId);
  if (newLotId !== null)
    connection.sqlite
      .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
      .run(snapshotId, newLotId);
  setSourceHead(connection, binder.sourceNamespace, snapshotId, changedAt);
  return snapshotId;
}

/**
 * Adds copies to one binder inside the caller's transaction. They join a stack
 * whose every fact is equal; otherwise `insertLot` stores them as their own row.
 */
function addCopiesToBinder(
  connection: DatabaseConnection,
  input: {
    collectionId: string;
    expectedActiveSnapshotId: string;
    facts: BinderCopyFacts;
    quantity: number;
    changedAt: string;
    insertLot(newLotId: string, sourceNamespace: string): void;
  },
): { collectionId: string; snapshotId: string; lotId: string } {
  const binder = openBinder(connection, input.collectionId, input.expectedActiveSnapshotId);
  const key = factsKey(input.facts);
  // Copies without a printing are only a name, which never proves two stacks equal.
  const twin = lotRows(connection, binder.activeSnapshotId, {
    where: "lot.printing_id",
    value: input.facts.printingId,
  }).find((lot) => factsKey(lot) === key && lot.quantity + input.quantity <= MAXIMUM_MERGED_QUANTITY);
  const lotId = randomUUID();
  if (twin) prepareCopyLotFacts(connection)(twin.lotId, lotId, twin.quantity + input.quantity, binder.sourceNamespace);
  else input.insertLot(lotId, binder.sourceNamespace);
  const snapshotId = replaceLot(connection, binder, twin?.lotId ?? null, lotId, input.changedAt);
  return { collectionId: binder.collectionId, snapshotId, lotId };
}

/** Adds new copies to one binder inside the caller's transaction, with every fact the caller left out unknown. */
export function addHoldingToBinder(
  connection: DatabaseConnection,
  binder: { collectionId: string; expectedActiveSnapshotId: string },
  input: Pick<ManualHoldingInput, "oracleId" | "printingId" | "finish" | "quantity" | "condition" | "language">,
  changedAt: string,
): { collectionId: string; snapshotId: string; lotId: string } {
  const holding = validateManualHolding(catalogForUserWrite(connection), input);
  return addCopiesToBinder(connection, {
    collectionId: binder.collectionId,
    expectedActiveSnapshotId: binder.expectedActiveSnapshotId,
    facts: {
      oracleId: holding.oracleId ?? null,
      printingId: holding.printingId ?? null,
      finish: holding.finish ?? null,
      condition: holding.condition,
      language: holding.language ?? null,
      purchasePriceAmount: null,
      purchasePriceCurrency: null,
      acquiredAt: null,
      mergedProxyState: null,
      rawValuesJson: null,
      // lotMarksSql reads an unmarked manual lot with no import row as unknown for all three marks.
      signed: null,
      altered: null,
      misprint: null,
    },
    quantity: holding.quantity,
    changedAt,
    insertLot: (newLotId, sourceNamespace) =>
      insertManualLot(connection, newLotId, sourceNamespace, holding, changedAt),
  });
}

export type NamedCollectionCardAddOptions = NamedCollectionCardAddRequest & {
  collectionId: string;
  changedAt: string;
};

/** The printing and finish must be in the active card version; a retained older version does not count. */
function requireActivePrinting(
  catalog: DatabaseConnection,
  { printingId, finish }: Pick<NamedCollectionCardAddRequest, "printingId" | "finish">,
): void {
  const [printings] = catalogLookupTables(catalog, "printings");
  if (!catalog.sqlite.prepare(`SELECT 1 FROM ${printings} WHERE printing_id=?`).get(printingId))
    throw new CollectionStoreError("That printing is not in the card database.", "invalid-manual-holding");
  const [finishes] = catalogLookupTables(catalog, "printing_finishes");
  if (!catalog.sqlite.prepare(`SELECT 1 FROM ${finishes} WHERE printing_id=? AND finish=?`).get(printingId, finish))
    throw new CollectionStoreError("That printing does not have that finish.", "invalid-manual-holding");
}

/** Adds new copies of one exact printing and finish to a binder in one transaction, or writes nothing. */
export function applyNamedCollectionCardAdd(
  connection: DatabaseConnection,
  options: NamedCollectionCardAddOptions,
): NamedCollectionCardAddResponse {
  const { collectionId: rawCollectionId, changedAt: rawChangedAt, ...body } = options;
  const { expectedActiveSnapshotId, condition, language, ...copies } = namedCollectionCardAddRequestSchema.parse(body);
  const collectionId = namedCollectionIdSchema.parse(rawCollectionId);
  const changedAt = timestampSchema.parse(rawChangedAt);
  assertMergeSupported(connection);
  requireActivePrinting(catalogForUserWrite(connection), copies);
  const apply = connection.sqlite.transaction((): NamedCollectionCardAddResponse => {
    const added = addHoldingToBinder(
      connection,
      { collectionId, expectedActiveSnapshotId },
      { ...copies, ...(condition && { condition }), ...(language && { language }) },
      changedAt,
    );
    if ((connection.sqlite.pragma("foreign_key_check") as unknown[]).length > 0)
      throw new Error("Binder card transaction violated foreign keys.");
    return namedCollectionCardAddResponseSchema.parse(added);
  });
  return apply.immediate();
}

/** Removes, moves or copies part of one binder lot in one transaction, or writes nothing. */
export function applyNamedCollectionLotTransfer(
  connection: DatabaseConnection,
  options: NamedCollectionLotTransferOptions,
): NamedCollectionLotTransferResponse {
  const { collectionId: rawCollectionId, lotId: rawLotId, changedAt: rawChangedAt, ...body } = options;
  const request = namedCollectionLotTransferRequestSchema.parse(body);
  const collectionId = namedCollectionIdSchema.parse(rawCollectionId);
  const lotId = uuidSchema.parse(rawLotId);
  const changedAt = timestampSchema.parse(rawChangedAt);
  const { quantity } = request;
  const target = request.action === "remove" ? null : request.target;
  if (target?.collectionId === collectionId)
    throw new CollectionStoreError("Choose a different binder.", "named-collection-merge-same-binder");
  assertMergeSupported(connection);
  const apply = connection.sqlite.transaction((): NamedCollectionLotTransferResponse => {
    const source = openBinder(connection, collectionId, request.expectedActiveSnapshotId);
    const lot = lotRows(connection, source.activeSnapshotId, { where: "lot.id", value: lotId })[0];
    if (!lot) throw new CollectionStoreError("This card is no longer in the binder.", "manual-lot-not-found");
    if (quantity > lot.quantity)
      throw new CollectionStoreError(
        `Enter a whole number from 1 to ${lot.quantity.toLocaleString("en-US")}.`,
        "invalid-manual-holding",
      );
    const copyLotFacts = prepareCopyLotFacts(connection);
    const added =
      target &&
      addCopiesToBinder(connection, {
        ...target,
        facts: lot,
        quantity,
        changedAt,
        // Same as a deck move or binder merge: the new row keeps its import row, so nothing in it is lost.
        insertLot: (newLotId, sourceNamespace) => copyLotFacts(lotId, newLotId, quantity, sourceNamespace),
      });
    let snapshotId = source.activeSnapshotId;
    let remainingLotId: string | null = lotId;
    if (request.action !== "copy") {
      const remaining = lot.quantity - quantity;
      remainingLotId = remaining > 0 ? randomUUID() : null;
      if (remainingLotId) copyLotFacts(lotId, remainingLotId, remaining, source.sourceNamespace);
      snapshotId = replaceLot(connection, source, lotId, remainingLotId, changedAt);
    }
    if ((connection.sqlite.pragma("foreign_key_check") as unknown[]).length > 0)
      throw new Error("Binder card transaction violated foreign keys.");
    return namedCollectionLotTransferResponseSchema.parse({
      action: request.action,
      collectionId,
      lotId,
      quantity,
      snapshotId,
      remainingLotId,
      target: added,
    });
  });
  return apply.immediate();
}

export function prepareNamedCollectionLotTransferForCatalogWrite(
  catalog: DatabaseConnection,
  options: NamedCollectionLotTransferOptions,
) {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly)
    throw new Error("Expected a verified readonly catalog lease");
  const input = Object.freeze({ ...options });
  return Object.freeze({
    apply(user: DatabaseConnection): NamedCollectionLotTransferResponse {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog)
        throw new Error("Prepared binder card change requires its exact catalog user-write context");
      return applyNamedCollectionLotTransfer(user, input);
    },
  });
}

export function prepareNamedCollectionCardAddForCatalogWrite(
  catalog: DatabaseConnection,
  options: NamedCollectionCardAddOptions,
) {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly)
    throw new Error("Expected a verified readonly catalog lease");
  const input = Object.freeze({ ...options });
  // Refused here with a plain reason, before the registry fails on an unknown identity.
  requireActivePrinting(catalog, input);
  return Object.freeze({
    options: input,
    apply(user: DatabaseConnection): NamedCollectionCardAddResponse {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog)
        throw new Error("Prepared binder card addition requires its exact catalog user-write context");
      return applyNamedCollectionCardAdd(user, input);
    },
  });
}
