import { createHash, randomUUID } from "node:crypto";
import {
  decimalStringSchema,
  isInternalCollectionNamespace,
  namedCollectionIdSchema,
  timestampSchema,
} from "@mtg-tool/shared";
import { isCatalogReadView } from "./catalog-read-view.js";
import { catalogForUserWrite, isCatalogUserWrite } from "./catalog-user-write-context.js";
import { CollectionStoreError, latestComparisonPriceLookup } from "./collection-store.js";
import type { DatabaseConnection } from "./database.js";
import { hasInventoryLotFlags, hasMergedProxyState } from "./lot-proxy-status.js";
import { normalizePurchaseAmount } from "./named-collection-lot-merge-store.js";
import { resolveNamedCollectionScope } from "./named-collection-read.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";

export type NamedCollectionLotPriceResetMode = "today" | "clear";

/** One changed lot: all other columns are copied from the reviewed source lot. */
export interface NamedCollectionLotPriceResetLot {
  lotId: string;
  quantity: number;
  targetAmount: string | null;
  targetCurrency: string | null;
}

export interface NamedCollectionLotPriceResetReview {
  collectionId: string;
  displayName: string;
  activeSnapshotId: string;
  mode: NamedCollectionLotPriceResetMode;
  stateHash: string;
  changedCopies: number;
  changedLots: number;
  alreadySameCopies: number;
  withoutPriceCopies: number;
  totalBefore: string | null;
  totalAfter: string | null;
  lots: readonly NamedCollectionLotPriceResetLot[];
}

export interface ApplyNamedCollectionLotPriceResetOptions {
  collectionId: string;
  mode: NamedCollectionLotPriceResetMode;
  expectedActiveSnapshotId: string;
  expectedReviewHash: string;
  resetAt?: string;
}

export interface NamedCollectionLotPriceResetResult {
  collectionId: string;
  previousSnapshotId: string;
  snapshotId: string;
  changedLots: number;
  changedCopies: number;
  timestamp: string;
}

interface LotRow {
  lotId: string;
  oracleId: string | null;
  quantity: number;
  printingId: string | null;
  finish: string | null;
  condition: string;
  language: string | null;
  sourceKind: string;
  importBatchId: string | null;
  importRowOrdinal: number | null;
  purchasePriceAmount: string | null;
  purchasePriceCurrency: string | null;
  acquiredAt: string | null;
  createdAt: string;
  mergedProxyState?: string | null;
  signed?: number | null;
  altered?: number | null;
  misprint?: number | null;
}

const PRICE_SCALE = 8;
const PRICE_FACTOR = 10n ** BigInt(PRICE_SCALE);

function parseMode(mode: unknown): NamedCollectionLotPriceResetMode {
  if (mode !== "today" && mode !== "clear")
    throw new CollectionStoreError("A paid price reset mode is required.", "named-collection-lot-merge-invalid");
  return mode;
}

function resetScope(connection: DatabaseConnection, collectionId: string) {
  const scope = resolveNamedCollectionScope(connection, collectionId, { allowInternal: true });
  if (scope.state === "unavailable")
    throw new CollectionStoreError(
      "Named collection metadata is unavailable.",
      "named-collection-metadata-unsupported",
    );
  if (scope.state === "not-found")
    throw new CollectionStoreError("Named collection not found.", "named-collection-not-found");
  if (
    hasRegisteredDeckFacet(connection.sqlite) &&
    connection.sqlite.prepare("SELECT 1 FROM registered_decks WHERE collection_id = ?").get(collectionId)
  )
    throw new CollectionStoreError(
      "A registered deck is changed in Decks, not in a binder.",
      "named-collection-registered-deck",
    );
  if (isInternalCollectionNamespace(scope.sourceNamespace))
    throw new CollectionStoreError(
      "Reserved internal collections cannot be changed.",
      "named-collection-internal-protected",
    );
  if (scope.activeSnapshotId === null)
    throw new CollectionStoreError("Binder has no active editable snapshot.", "named-collection-stale-head");
  return { ...scope, activeSnapshotId: scope.activeSnapshotId };
}

function readLots(
  connection: DatabaseConnection,
  scope: { activeSnapshotId: string; sourceNamespace: string },
): LotRow[] {
  const extra = `${hasInventoryLotFlags(connection.sqlite) ? ", lot.signed, lot.altered, lot.misprint" : ""}${
    hasMergedProxyState(connection.sqlite) ? ", lot.merged_proxy_state" : ""
  }`;
  return connection.sqlite
    .prepare(`
      SELECT
        lot.id AS lotId,
        lot.oracle_id AS oracleId,
        lot.quantity,
        lot.printing_id AS printingId,
        lot.finish,
        lot.condition,
        lot.language,
        lot.source_kind AS sourceKind,
        lot.import_batch_id AS importBatchId,
        lot.import_row_ordinal AS importRowOrdinal,
        lot.purchase_price_amount AS purchasePriceAmount,
        lot.purchase_price_currency AS purchasePriceCurrency,
        lot.acquired_at AS acquiredAt,
        lot.created_at AS createdAt${extra}
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE member.snapshot_id = ? AND lot.source_namespace = ?
      ORDER BY lot.id
    `)
    .all(scope.activeSnapshotId, scope.sourceNamespace) as LotRow[];
}

function normalizedPriceText(value: string): string | null {
  const normalized = normalizePurchaseAmount(value);
  if (normalized === null || !decimalStringSchema.safeParse(normalized).success) return null;
  return normalized;
}

function amountToScaled(value: string): bigint | null {
  const match = /^(0|[1-9]\d{0,17})(?:\.(\d{1,8}))?$/u.exec(value);
  if (!match) return null;
  return BigInt(match[1]!) * PRICE_FACTOR + BigInt((match[2] ?? "").padEnd(PRICE_SCALE, "0") || "0");
}

function scaledToAmount(value: bigint): string {
  const digits = value.toString().padStart(PRICE_SCALE + 1, "0");
  return normalizePurchaseAmount(`${digits.slice(0, -PRICE_SCALE)}.${digits.slice(-PRICE_SCALE)}`) ?? "0";
}

function samePaidPrice(
  amount: string | null,
  currency: string | null,
  targetAmount: string | null,
  targetCurrency: string | null,
): boolean {
  if (amount === null && currency === null) return targetAmount === null && targetCurrency === null;
  if (amount === null || currency === null || targetAmount === null || targetCurrency === null) return false;
  if (currency !== targetCurrency) return false;
  const current = normalizedPriceText(amount);
  return current !== null && current === targetAmount;
}

/**
 * Read-only preview of a whole-binder paid price reset. Every distinct
 * printing/finish pair is priced once through the binder's own comparison
 * lookup; no lot is merged, split or otherwise changed here.
 */
export function reviewNamedCollectionLotPriceReset(
  connection: DatabaseConnection,
  collectionIdInput: string,
  modeInput: NamedCollectionLotPriceResetMode,
  priceSource: DatabaseConnection = connection,
): NamedCollectionLotPriceResetReview {
  const collectionId = namedCollectionIdSchema.parse(collectionIdInput);
  const mode = parseMode(modeInput);
  const scope = resetScope(connection, collectionId);
  const rows = readLots(connection, scope);
  const stateHash = createHash("sha256").update(JSON.stringify(rows)).digest("hex");

  const pairPrices = new Map<string, string | null>();
  if (mode === "today") {
    const latestPrice = latestComparisonPriceLookup(priceSource);
    for (const row of rows) {
      if (!row.printingId || !row.finish) continue;
      const key = `${row.printingId}\u0000${row.finish}`;
      if (pairPrices.has(key)) continue;
      const raw = latestPrice(row.printingId, row.finish);
      pairPrices.set(key, raw === null ? null : normalizedPriceText(raw));
    }
  }

  let changedLots = 0;
  let changedCopies = 0;
  let alreadySameCopies = 0;
  let withoutPriceCopies = 0;
  let totalsValid = true;
  let hasNonUsd = false;
  let totalBefore = 0n;
  let totalAfter = 0n;
  const lots: NamedCollectionLotPriceResetLot[] = [];

  const addTotal = (amount: string | null, currency: string | null, quantity: number): bigint | null => {
    if (amount === null && currency === null) return 0n;
    if (currency !== "USD" || amount === null) {
      if (currency !== "USD") hasNonUsd = true;
      else totalsValid = false;
      return null;
    }
    const scaled = amountToScaled(amount);
    if (scaled === null) {
      totalsValid = false;
      return null;
    }
    return scaled * BigInt(quantity);
  };

  for (const row of rows) {
    const currentAmount = row.purchasePriceAmount;
    const currentCurrency = row.purchasePriceCurrency;
    let targetAmount: string | null;
    let targetCurrency: string | null;
    let withoutPrice = false;

    if (mode === "clear") {
      targetAmount = null;
      targetCurrency = null;
    } else if (!row.printingId || !row.finish) {
      withoutPrice = true;
      targetAmount = currentAmount;
      targetCurrency = currentCurrency;
    } else {
      const price = pairPrices.get(`${row.printingId}\u0000${row.finish}`) ?? null;
      if (price === null) {
        withoutPrice = true;
        targetAmount = currentAmount;
        targetCurrency = currentCurrency;
      } else {
        targetAmount = price;
        targetCurrency = "USD";
      }
    }

    const unchanged = withoutPrice || samePaidPrice(currentAmount, currentCurrency, targetAmount, targetCurrency);
    const afterAmount = unchanged ? currentAmount : targetAmount;
    const afterCurrency = unchanged ? currentCurrency : targetCurrency;

    const beforeTotal = addTotal(currentAmount, currentCurrency, row.quantity);
    const afterTotal = addTotal(afterAmount, afterCurrency, row.quantity);
    if (beforeTotal !== null) totalBefore += beforeTotal;
    if (afterTotal !== null) totalAfter += afterTotal;

    if (withoutPrice) {
      withoutPriceCopies += row.quantity;
    } else if (unchanged) {
      alreadySameCopies += row.quantity;
    } else {
      changedLots += 1;
      changedCopies += row.quantity;
      lots.push(Object.freeze({ lotId: row.lotId, quantity: row.quantity, targetAmount, targetCurrency }));
    }
  }

  const totalsKnown = !hasNonUsd && totalsValid;
  return Object.freeze({
    collectionId,
    displayName: scope.displayName,
    activeSnapshotId: scope.activeSnapshotId,
    mode,
    stateHash,
    changedCopies,
    changedLots,
    alreadySameCopies,
    withoutPriceCopies,
    totalBefore: totalsKnown ? scaledToAmount(totalBefore) : null,
    totalAfter: totalsKnown ? scaledToAmount(totalAfter) : null,
    lots: Object.freeze(lots),
  });
}

export function lotPriceResetReviewHash(review: NamedCollectionLotPriceResetReview): string {
  return createHash("sha256").update(JSON.stringify(review)).digest("hex");
}

function stale(): never {
  throw new CollectionStoreError(
    "The binder or prices changed since they were reviewed. Review the reset again.",
    "named-collection-lot-merge-stale",
  );
}

function nothingToChange(): never {
  throw new CollectionStoreError("Nothing to change.", "named-collection-lot-merge-invalid");
}

/**
 * One success snapshot of the binder. Every changed lot is copied with all
 * other columns intact; previous snapshots and original lots stay untouched,
 * so the ordinary binder undo restores the reviewed paid prices.
 */
export function applyNamedCollectionLotPriceReset(
  connection: DatabaseConnection,
  options: ApplyNamedCollectionLotPriceResetOptions,
): NamedCollectionLotPriceResetResult {
  const collectionId = namedCollectionIdSchema.parse(options.collectionId);
  const mode = parseMode(options.mode);
  const expectedActiveSnapshotId = options.expectedActiveSnapshotId;
  if (
    typeof expectedActiveSnapshotId !== "string" ||
    expectedActiveSnapshotId.length < 1 ||
    expectedActiveSnapshotId.length > 200
  )
    throw new CollectionStoreError("The reviewed binder head is invalid.", "named-collection-lot-merge-invalid");
  if (typeof options.expectedReviewHash !== "string" || !/^[0-9a-f]{64}$/u.test(options.expectedReviewHash))
    throw new CollectionStoreError("The reviewed price reset is invalid.", "named-collection-lot-merge-invalid");
  const resetAt = timestampSchema.parse(options.resetAt ?? new Date().toISOString());

  const apply = connection.sqlite.transaction(() => {
    const scope = resetScope(connection, collectionId);
    if (scope.activeSnapshotId !== expectedActiveSnapshotId) stale();
    const review = reviewNamedCollectionLotPriceReset(connection, collectionId, mode, catalogForUserWrite(connection));
    if (lotPriceResetReviewHash(review) !== options.expectedReviewHash) stale();
    if (review.changedLots === 0) nothingToChange();

    const snapshotId = randomUUID();
    const changedLotIds = JSON.stringify(review.lots.map((lot) => lot.lotId));
    connection.sqlite
      .prepare(`
        INSERT INTO collection_snapshots (
          id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at
        ) VALUES (?, ?, ?, NULL, 'manual-edit', ?)
      `)
      .run(snapshotId, scope.sourceNamespace, scope.activeSnapshotId, resetAt);
    connection.sqlite
      .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
        SELECT ?, inventory_lot_id FROM collection_snapshot_lots
        WHERE snapshot_id = ? AND inventory_lot_id NOT IN (SELECT value FROM json_each(?))
      `)
      .run(snapshotId, scope.activeSnapshotId, changedLotIds);

    const hasFlags = hasInventoryLotFlags(connection.sqlite);
    const hasProxy = hasMergedProxyState(connection.sqlite);
    const flagColumns = hasFlags ? ", signed, altered, misprint" : "";
    const proxyColumn = hasProxy ? ", merged_proxy_state" : "";
    const insertLot = connection.sqlite.prepare(`
      INSERT INTO inventory_lots (
        id, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, import_batch_id, import_row_ordinal,
        purchase_price_amount, purchase_price_currency, acquired_at, created_at${flagColumns}${proxyColumn}
      )
      SELECT ?, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, import_batch_id, import_row_ordinal,
        ?, ?, acquired_at, ?${flagColumns}${proxyColumn}
      FROM inventory_lots WHERE id = ?
    `);
    const insertMember = connection.sqlite.prepare(
      "INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)",
    );
    for (const lot of review.lots) {
      const replacementLotId = randomUUID();
      insertLot.run(replacementLotId, lot.targetAmount, lot.targetCurrency, resetAt, lot.lotId);
      insertMember.run(snapshotId, replacementLotId);
    }

    connection.sqlite
      .prepare(`
        INSERT INTO collection_source_heads (source_namespace, active_snapshot_id) VALUES (?, ?)
        ON CONFLICT (source_namespace) DO UPDATE SET active_snapshot_id = excluded.active_snapshot_id
      `)
      .run(scope.sourceNamespace, snapshotId);
    connection.sqlite
      .prepare("UPDATE collection_sources SET updated_at = ? WHERE namespace = ?")
      .run(resetAt, scope.sourceNamespace);
    if ((connection.sqlite.pragma("foreign_key_check") as unknown[]).length > 0)
      throw new Error("Binder price reset transaction violated foreign keys.");
    return Object.freeze({
      collectionId,
      previousSnapshotId: scope.activeSnapshotId,
      snapshotId,
      changedLots: review.changedLots,
      changedCopies: review.changedCopies,
      timestamp: resetAt,
    });
  });
  return apply.immediate();
}

export function prepareNamedCollectionLotPriceResetForCatalogWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionLotPriceResetOptions,
): {
  readonly reviewed: NamedCollectionLotPriceResetReview;
  apply(user: DatabaseConnection): NamedCollectionLotPriceResetResult;
} {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly)
    throw new Error("Expected a verified readonly catalog lease");
  const reviewed = reviewNamedCollectionLotPriceReset(catalog, options.collectionId, options.mode);
  if (
    reviewed.activeSnapshotId !== options.expectedActiveSnapshotId ||
    lotPriceResetReviewHash(reviewed) !== options.expectedReviewHash
  )
    stale();
  const input = Object.freeze({ ...options });
  return Object.freeze({
    reviewed,
    apply(user: DatabaseConnection): NamedCollectionLotPriceResetResult {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog)
        throw new Error("Prepared binder price reset requires its exact catalog user-write context");
      return applyNamedCollectionLotPriceReset(user, input);
    },
  });
}
