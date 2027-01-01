import { randomUUID } from "node:crypto";
import {
  type Finish,
  finishSchema,
  type NamedCollectionLotBulkRequest,
  type NamedCollectionLotBulkResponse,
  namedCollectionIdSchema,
  namedCollectionLotBulkRequestSchema,
  namedCollectionLotBulkResponseSchema,
  timestampSchema,
} from "@mtg-tool/shared";
import { catalogForUserWrite } from "./catalog-user-write-context.js";
import { CollectionStoreError, prepareCorrectedLotCopy, validateManualHolding } from "./collection-store.js";
import type { DatabaseConnection } from "./database.js";
import { MAXIMUM_MERGED_QUANTITY } from "./named-collection-lot-merge-store.js";
import { factsKey, lotRows, openBinder } from "./named-collection-lot-transfer-store.js";
import { assertMergeSupported } from "./named-collection-merge-store.js";
import { insertSnapshot, prepareCopyLotFacts, setSourceHead } from "./registered-deck-store.js";

export type NamedCollectionLotBulkOptions = NamedCollectionLotBulkRequest & {
  collectionId: string;
  changedAt: string;
};

type Binder = ReturnType<typeof openBinder>;

function readSelection(connection: DatabaseConnection, collectionId: string, request: NamedCollectionLotBulkRequest) {
  assertMergeSupported(connection);
  const source = openBinder(connection, collectionId, request.lots[0]!.expectedActiveSnapshotId);
  const rows = new Map(lotRows(connection, source.activeSnapshotId).map((lot) => [lot.lotId, lot]));
  const selected = request.lots.map(({ lotId, quantity, expectedActiveSnapshotId }) => {
    if (expectedActiveSnapshotId !== source.activeSnapshotId)
      throw new CollectionStoreError("The binder changed since it was read.", "stale-source-head");
    const lot = rows.get(lotId);
    if (!lot || lot.sourceNamespace !== source.sourceNamespace)
      throw new CollectionStoreError("This card is no longer in the binder.", "manual-lot-not-found");
    if (quantity > lot.quantity)
      throw new CollectionStoreError(
        `Enter a whole number from 1 to ${lot.quantity.toLocaleString("en-US")}.`,
        "invalid-manual-holding",
      );
    return { lot, quantity };
  });
  return { source, selected };
}

/** Prove the exact printing and finish only for edits that change either one. */
function editIdentities(
  catalog: DatabaseConnection,
  request: NamedCollectionLotBulkRequest,
  selected: ReturnType<typeof readSelection>["selected"],
) {
  const identities = new Map<string, { printingId: string; finish: Finish }>();
  if (request.action !== "edit" || (request.changes.printingId === undefined && request.changes.finish === undefined))
    return [];
  for (const { lot } of selected) {
    const printingId = request.changes.printingId ?? lot.printingId;
    const finish = finishSchema.safeParse(request.changes.finish ?? lot.finish).data;
    const key = JSON.stringify([lot.oracleId, printingId, finish]);
    if (identities.has(key)) continue;
    if (!printingId || !finish || !lot.oracleId)
      throw new CollectionStoreError("Selected printing and finish do not resolve together.", "invalid-manual-holding");
    const resolved = validateManualHolding(catalog, { oracleId: lot.oracleId, printingId, finish, quantity: 1 });
    if (resolved.oracleId !== lot.oracleId || resolved.printingId !== printingId || resolved.finish !== finish)
      throw new CollectionStoreError("Selected printing and finish do not resolve together.", "invalid-manual-holding");
    identities.set(key, { printingId, finish });
  }
  return [...identities.values()];
}

export function reviewBulkLotEditIdentities(catalog: DatabaseConnection, options: NamedCollectionLotBulkOptions) {
  if (options.action !== "edit" || (options.changes.printingId === undefined && options.changes.finish === undefined))
    return [];
  return editIdentities(catalog, options, readSelection(catalog, options.collectionId, options).selected);
}

function advanceBinder(
  connection: DatabaseConnection,
  binder: Binder,
  changedAt: string,
  removed: Iterable<string>,
  added: Iterable<string>,
) {
  const snapshotId = insertSnapshot(connection, binder.sourceNamespace, binder.activeSnapshotId, changedAt);
  const insertMember = connection.sqlite.prepare(
    "INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)",
  );
  connection.sqlite
    .prepare(`
    INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
    SELECT ?, inventory_lot_id FROM collection_snapshot_lots
    WHERE snapshot_id = ? AND inventory_lot_id NOT IN (SELECT value FROM json_each(?))
  `)
    .run(snapshotId, binder.activeSnapshotId, JSON.stringify([...removed]));
  for (const lotId of added) insertMember.run(snapshotId, lotId);
  setSourceHead(connection, binder.sourceNamespace, snapshotId, changedAt);
  return { collectionId: binder.collectionId, expectedActiveSnapshotId: snapshotId };
}

function addSelectedCopies(
  connection: DatabaseConnection,
  target: Binder,
  selected: ReturnType<typeof readSelection>["selected"],
  copy: ReturnType<typeof prepareCopyLotFacts>,
  changedAt: string,
) {
  type Stack = { id: string; originalId: string; quantity: number };
  const stacks = new Map<string, Stack[]>();
  for (const row of lotRows(connection, target.activeSnapshotId)) {
    if (row.printingId === null || row.quantity >= MAXIMUM_MERGED_QUANTITY) continue;
    const key = factsKey(row);
    const stack = { id: row.lotId, originalId: row.lotId, quantity: row.quantity };
    const group = stacks.get(key);
    if (group) group.push(stack);
    else stacks.set(key, [stack]);
  }
  const added = new Map<string, Stack>();
  const removed = new Set<string>();
  for (const { lot, quantity } of selected) {
    const key = factsKey(lot);
    const group = lot.printingId === null ? undefined : (stacks.get(key) ?? []);
    // Like one-lot transfer, take the first eligible identical stack in lot-id order.
    const index = group?.findIndex((stack) => stack.quantity + quantity <= MAXIMUM_MERGED_QUANTITY) ?? -1;
    const twin = index < 0 ? undefined : group!.splice(index, 1)[0];
    if (twin && !added.delete(twin.id)) removed.add(twin.id);
    const stack = {
      id: randomUUID(),
      originalId: twin?.originalId ?? lot.lotId,
      quantity: quantity + (twin?.quantity ?? 0),
    };
    added.set(stack.id, stack);
    if (group && stack.quantity < MAXIMUM_MERGED_QUANTITY) {
      const next = group.findIndex(({ id }) => id > stack.id);
      group.splice(next < 0 ? group.length : next, 0, stack);
      stacks.set(key, group);
    }
  }
  for (const { id, originalId, quantity } of added.values()) copy(originalId, id, quantity, target.sourceNamespace);
  return advanceBinder(connection, target, changedAt, removed, added.keys());
}

/** Each changed binder gets exactly one successor snapshot in the same transaction. */
export function applyNamedCollectionLotBulk(
  connection: DatabaseConnection,
  options: NamedCollectionLotBulkOptions,
): NamedCollectionLotBulkResponse {
  const { collectionId: rawId, changedAt: rawAt, ...body } = options;
  const collectionId = namedCollectionIdSchema.parse(rawId);
  const changedAt = timestampSchema.parse(rawAt);
  const request = namedCollectionLotBulkRequestSchema.parse(body);
  const targetGuard = "target" in request ? request.target : undefined;
  if (targetGuard?.collectionId === collectionId)
    throw new CollectionStoreError("Choose a different binder.", "named-collection-merge-same-binder");

  return connection.sqlite
    .transaction(() => {
      const { source, selected } = readSelection(connection, collectionId, request);
      const target =
        targetGuard && openBinder(connection, targetGuard.collectionId, targetGuard.expectedActiveSnapshotId);
      editIdentities(catalogForUserWrite(connection), request, selected);
      const copy = prepareCopyLotFacts(connection);
      const undo = [];
      if (target) undo.push(addSelectedCopies(connection, target, selected, copy, changedAt));
      if (request.action !== "copy") {
        const edit = request.action === "edit" ? prepareCorrectedLotCopy(connection, request.changes) : undefined;
        const added: string[] = [];
        for (const { lot, quantity } of selected) {
          if (lot.quantity > quantity) {
            const id = randomUUID();
            copy(lot.lotId, id, lot.quantity - quantity, source.sourceNamespace);
            added.push(id);
          }
          if (edit) {
            const id = randomUUID();
            edit(lot.lotId, id, quantity, changedAt);
            added.push(id);
          }
        }
        undo.unshift(
          advanceBinder(
            connection,
            source,
            changedAt,
            selected.map(({ lot }) => lot.lotId),
            added,
          ),
        );
      }
      if ((connection.sqlite.pragma("foreign_key_check") as unknown[]).length > 0)
        throw new Error("Binder card transaction violated foreign keys.");
      return namedCollectionLotBulkResponseSchema.parse({ undo });
    })
    .immediate();
}
