import { createHash, randomUUID } from "node:crypto";
import { type Finish, namedCollectionIdSchema, timestampSchema, uuidSchema } from "@mtg-tool/shared";
import type Database from "better-sqlite3";
import { isCatalogReadView } from "./catalog-read-view.js";
import { catalogForUserWrite, isCatalogUserWrite } from "./catalog-user-write-context.js";
import { CollectionStoreError } from "./collection-store.js";
import type { DatabaseConnection } from "./database.js";
import { lotCardSql } from "./lot-card-identity.js";
import {
  hasInventoryLotFlags,
  hasMergedProxyState,
  type InventoryLotMarks,
  inventoryLotMarks,
  type LotProxyStatus,
  lotMarksSql,
  lotMergedProxyStateSql,
  lotProxyStatus,
  lotSourceRowJsonSql,
} from "./lot-proxy-status.js";
import { resolveNamedCollectionScope } from "./named-collection-read.js";

export const MAXIMUM_MERGED_QUANTITY = 1_000_000;

export type NamedCollectionMergedProxy = "true" | "false" | "unknown";

/**
 * One reviewed merge group. The amount is the quantity-weighted average and the
 * acquisition date the earliest. `groupId` is derived from the merge properties.
 */
export interface NamedCollectionLotMergeGroup {
  groupId: string;
  lotIds: readonly string[];
  quantity: number;
  displayName: string;
  oracleId: string;
  printingId: string;
  finish: Finish | null;
  condition: string;
  language: string | null;
  purchasePriceAmount: string | null;
  purchasePriceCurrency: string | null;
  acquiredAt: string | null;
  mergedProxyState: NamedCollectionMergedProxy;
}

export interface NamedCollectionLotMergeReview {
  collectionId: string;
  displayName: string;
  activeSnapshotId: string;
  groups: readonly NamedCollectionLotMergeGroup[];
}

/** The caller echoes the reviewed group identity, membership and total, never its facts. */
export interface NamedCollectionLotMergeSelection {
  groupId: string;
  lotIds: readonly string[];
  quantity: number;
}

export interface ApplyNamedCollectionLotMergeOptions {
  collectionId: string;
  expectedActiveSnapshotId: string;
  groups: readonly NamedCollectionLotMergeSelection[];
  mergedAt?: string;
}

export interface AppliedNamedCollectionLotMergeGroup {
  groupId: string;
  lotIds: readonly string[];
  mergedLotId: string;
  quantity: number;
  displayName: string;
}

export interface NamedCollectionLotMergeResult {
  collectionId: string;
  previousSnapshotId: string;
  snapshotId: string;
  groups: readonly AppliedNamedCollectionLotMergeGroup[];
  timestamp: string;
}

interface LotMergeRow extends InventoryLotMarks {
  lotId: string;
  quantity: number;
  oracleId: string;
  printingId: string;
  finish: Finish | null;
  condition: string;
  language: string | null;
  purchasePriceAmount: string | null;
  purchasePriceCurrency: string | null;
  acquiredAt: string | null;
  mergedProxyState: string | null;
  rawValuesJson: string | null;
}

interface GroupFacts {
  displayName: string;
  oracleId: string;
  printingId: string;
  finish: Finish | null;
  condition: string;
  language: string | null;
  purchasePriceAmount: string | null;
  purchasePriceCurrency: string | null;
  acquiredAt: string | null;
  mergedProxyState: NamedCollectionMergedProxy;
}

interface MutableGroup extends GroupFacts {
  groupId: string;
  lotIds: string[];
  quantity: number;
  quantityOverflow: boolean;
  purchasePriceTotalScaled: bigint;
  purchasePriceScale: number;
}

function tableExists(sqlite: Database.Database, table: string): boolean {
  return Boolean(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

/** Catalog read views expose `printings`/`oracle_cards` as TEMP VIEWs, not tables. */
function relationExists(sqlite: Database.Database, name: string): boolean {
  return Boolean(
    sqlite
      .prepare(`
        SELECT 1 FROM sqlite_master WHERE name=?
        UNION ALL SELECT 1 FROM sqlite_temp_master WHERE name=?
        LIMIT 1
      `)
      .get(name, name),
  );
}

function assertNameSource(nameSource: DatabaseConnection): void {
  if (!relationExists(nameSource.sqlite, "printings") || !relationExists(nameSource.sqlite, "oracle_cards"))
    throw new CollectionStoreError(
      "Binder card merges require the reviewed catalog for card names.",
      "named-collection-lot-merge-catalog-required",
    );
}

/**
 * The stored registry row that proves this printing's Oracle. Split stores keep
 * the verified `catalog_printing_identities` projection; the combined store keeps
 * the exact known printing row. `lotCardSql` below reads the same authority.
 */
function printingOracleSql(sqlite: Database.Database): string {
  if (tableExists(sqlite, "catalog_printing_identities"))
    return "(SELECT identity.oracle_id FROM catalog_printing_identities identity WHERE identity.printing_id = lot.printing_id)";
  if (tableExists(sqlite, "printings"))
    return `(SELECT CASE WHEN printing.oracle_id_state = 'known' THEN printing.oracle_id END
      FROM printings printing WHERE printing.printing_id = lot.printing_id)`;
  return "NULL";
}

function assertMergeSupported(connection: DatabaseConnection): void {
  if (!hasMergedProxyState(connection.sqlite))
    throw new CollectionStoreError(
      "Merging binder cards requires the current collection store.",
      "named-collection-upgrade-required",
    );
}

function mergeScope(
  connection: DatabaseConnection,
  collectionId: string,
): {
  collectionId: string;
  displayName: string;
  kind: "import" | "manual";
  sourceNamespace: string;
  activeSnapshotId: string;
} {
  const scope = resolveNamedCollectionScope(connection, collectionId);
  if (scope.state === "unavailable")
    throw new CollectionStoreError(
      "Named collection metadata is unavailable.",
      "named-collection-metadata-unsupported",
    );
  if (scope.state === "not-found")
    throw new CollectionStoreError("Named collection not found.", "named-collection-not-found");
  if (scope.activeSnapshotId === null)
    throw new CollectionStoreError("Binder has no active editable snapshot.", "named-collection-stale-head");
  return { ...scope, activeSnapshotId: scope.activeSnapshotId };
}

export function normalizePurchaseAmount(value: string | null): string | null {
  if (value === null || !value.includes(".")) return value;
  // Canonical unsigned decimal: drop insignificant trailing fractional zeroes.
  return value.replace(/\.?0+$/u, "") || "0";
}

export function normalizeAcquiredAt(value: string | null): string | null {
  if (value === null) return null;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return value;
  const extraFraction = /\.(\d+)/u.exec(value)?.[1]?.slice(3) ?? "";
  return new Date(instant).toISOString().replace(/Z$/u, `${extraFraction}Z`);
}

/** An unsigned decimal string as integer digits and its fractional digit count. */
function purchaseAmountDigits(value: string): { digits: bigint; scale: number } {
  const [whole = "0", fraction = ""] = value.split(".");
  return { digits: BigInt(`${whole}${fraction}` || "0"), scale: fraction.length };
}

/** Return an average only when it is exact at the supported eight decimal places. */
function averagePurchaseAmount(totalScaled: bigint, scale: number, quantity: number): string | null {
  const outputScale = 8;
  const numerator = totalScaled * 10n ** BigInt(outputScale - scale);
  const divisor = BigInt(quantity);
  if (numerator % divisor !== 0n) return null;
  const digits = (numerator / divisor).toString().padStart(outputScale + 1, "0");
  const whole = digits.slice(0, -outputScale);
  return normalizePurchaseAmount(`${whole}.${digits.slice(-outputScale)}`) ?? "0";
}

export function normalizedProxy(status: LotProxyStatus): NamedCollectionMergedProxy {
  if (status.state === "unknown") return "unknown";
  return status.value ? "true" : "false";
}

function groupKey(facts: GroupFacts): string {
  return JSON.stringify([
    facts.displayName,
    facts.oracleId,
    facts.printingId,
    facts.finish,
    facts.condition,
    facts.language,
    facts.purchasePriceAmount === null,
    facts.purchasePriceCurrency,
    facts.acquiredAt === null,
    facts.mergedProxyState,
  ]);
}

/**
 * The merged lot has no import row, so a Misprint, Altered or Signed flag in the
 * source row would be lost. Only lots whose raw row proves those flags are off
 * (or that have no raw row) may merge; an unreadable row never does. A mark on
 * the lot itself wins over its raw row, both ways.
 */
function hasNoMergeLosingFlags({ rawValuesJson, ...marks }: LotMergeRow): boolean {
  if (inventoryLotMarks.some((mark) => marks[mark] === 1)) return false;
  if (rawValuesJson === null) return true;
  let raw: unknown;
  try {
    raw = JSON.parse(rawValuesJson);
  } catch {
    return false;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  return inventoryLotMarks.every((key) => {
    if (marks[key] === 0) return true;
    const value = (raw as Record<string, unknown>)[key];
    return value == null || (typeof value === "string" && ["", "false"].includes(value.trim().toLowerCase()));
  });
}

function pairKey(printingId: string, oracleId: string): string {
  return `${printingId}\u0000${oracleId}`;
}

/**
 * The same sourced name the neutral CSV and text exports use:
 * `COALESCE(printing.name, oracle.name)`. A historical identity that the current
 * catalog can no longer name is not mergeable, because the merged manual lot has
 * no raw row to fall back to. The name comes from the reviewed catalog when the
 * writer is split.
 */
function readSourcedNames(nameSource: DatabaseConnection, rows: readonly LotMergeRow[]): Map<string, string> {
  const pairs = [
    ...new Map(
      rows.map((row) => [pairKey(row.printingId, row.oracleId), [row.printingId, row.oracleId] as const]),
    ).values(),
  ];
  if (pairs.length === 0) return new Map();
  const named = nameSource.sqlite
    .prepare(`
      SELECT
        json_extract(held.value, '$[0]') AS printingId,
        json_extract(held.value, '$[1]') AS oracleId,
        COALESCE(printing.name, oracle.name) AS displayName
      FROM json_each(?) held
      LEFT JOIN printings printing ON printing.printing_id = json_extract(held.value, '$[0]')
      LEFT JOIN oracle_cards oracle ON oracle.oracle_id = json_extract(held.value, '$[1]')
    `)
    .all(JSON.stringify(pairs)) as { printingId: string; oracleId: string; displayName: string | null }[];
  const names = new Map<string, string>();
  for (const row of named) {
    if (typeof row.displayName !== "string") continue;
    const displayName = row.displayName.trim();
    if (!displayName || /[\r\n\u0000]/u.test(row.displayName)) continue;
    names.set(pairKey(row.printingId, row.oracleId), displayName);
  }
  return names;
}

function readGroups(
  connection: DatabaseConnection,
  scope: { activeSnapshotId: string; sourceNamespace: string },
  nameSource: DatabaseConnection,
) {
  assertNameSource(nameSource);
  // A lot enters a group only when its stored Oracle and printing are both
  // present and the same registry row proves that exact pair. An unresolved or
  // name-only lot never matches, and nothing is grouped by card name.
  const rows = connection.sqlite
    .prepare(`
      SELECT
        lot.id AS lotId,
        lot.quantity,
        lot.oracle_id AS oracleId,
        lot.printing_id AS printingId,
        lot.finish,
        lot.condition,
        lot.language,
        lot.purchase_price_amount AS purchasePriceAmount,
        lot.purchase_price_currency AS purchasePriceCurrency,
        lot.acquired_at AS acquiredAt,
        ${lotMergedProxyStateSql("lot", connection.sqlite)} AS mergedProxyState,
        ${lotSourceRowJsonSql("lot")} AS rawValuesJson,
        ${lotMarksSql("lot", connection.sqlite)}
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE member.snapshot_id = ?
        AND lot.source_namespace = ?
        AND lot.oracle_id IS NOT NULL
        AND lot.printing_id IS NOT NULL
        AND ${lotCardSql("lot", connection.sqlite)} = lot.oracle_id
        AND ${printingOracleSql(connection.sqlite)} = lot.oracle_id
      ORDER BY lot.id
    `)
    .all(scope.activeSnapshotId, scope.sourceNamespace) as LotMergeRow[];
  const sourcedNames = readSourcedNames(nameSource, rows);

  const groups = new Map<string, MutableGroup>();
  for (const row of rows) {
    const displayName = sourcedNames.get(pairKey(row.printingId, row.oracleId));
    if (!displayName || !hasNoMergeLosingFlags(row)) continue;
    const facts = {
      displayName,
      oracleId: row.oracleId,
      printingId: row.printingId,
      finish: row.finish,
      condition: row.condition,
      language: row.language,
      purchasePriceAmount: normalizePurchaseAmount(row.purchasePriceAmount),
      purchasePriceCurrency: row.purchasePriceCurrency,
      acquiredAt: normalizeAcquiredAt(row.acquiredAt),
      mergedProxyState: normalizedProxy(lotProxyStatus(row.rawValuesJson, row.mergedProxyState)),
    };
    const key = groupKey(facts);
    let group = groups.get(key);
    if (!group) {
      group = {
        groupId: createHash("sha256").update(key).digest("hex").slice(0, 32),
        lotIds: [],
        quantity: 0,
        quantityOverflow: false,
        purchasePriceTotalScaled: 0n,
        purchasePriceScale: 0,
        ...facts,
      };
      groups.set(key, group);
    }
    group.lotIds.push(row.lotId);
    const nextQuantity = group.quantity + row.quantity;
    group.quantity = nextQuantity;
    if (!Number.isSafeInteger(nextQuantity) || nextQuantity > MAXIMUM_MERGED_QUANTITY) group.quantityOverflow = true;
    if (facts.purchasePriceAmount !== null) {
      const { digits, scale } = purchaseAmountDigits(facts.purchasePriceAmount);
      if (scale > group.purchasePriceScale) {
        group.purchasePriceTotalScaled *= 10n ** BigInt(scale - group.purchasePriceScale);
        group.purchasePriceScale = scale;
      }
      group.purchasePriceTotalScaled += digits * 10n ** BigInt(group.purchasePriceScale - scale) * BigInt(row.quantity);
    }
    if (facts.acquiredAt !== null && group.acquiredAt !== null) {
      const candidate = Date.parse(facts.acquiredAt);
      const current = Date.parse(group.acquiredAt);
      // Equal milliseconds can still differ in the remaining fraction before Z.
      if (
        candidate < current ||
        (candidate === current && facts.acquiredAt.slice(0, -1) < group.acquiredAt.slice(0, -1))
      )
        group.acquiredAt = facts.acquiredAt;
    }
  }

  return [...groups.values()]
    .filter((group) => group.lotIds.length > 1 && !group.quantityOverflow)
    .sort((left, right) => (left.groupId < right.groupId ? -1 : left.groupId > right.groupId ? 1 : 0))
    .flatMap((group): NamedCollectionLotMergeGroup[] => {
      const purchasePriceAmount =
        group.purchasePriceAmount === null
          ? null
          : averagePurchaseAmount(group.purchasePriceTotalScaled, group.purchasePriceScale, group.quantity);
      if (group.purchasePriceAmount !== null && purchasePriceAmount === null) return [];
      return [
        Object.freeze({
          groupId: group.groupId,
          lotIds: Object.freeze([...group.lotIds].sort()),
          quantity: group.quantity,
          displayName: group.displayName,
          oracleId: group.oracleId,
          printingId: group.printingId,
          finish: group.finish,
          condition: group.condition,
          language: group.language,
          purchasePriceAmount,
          purchasePriceCurrency: group.purchasePriceCurrency,
          acquiredAt: group.acquiredAt,
          mergedProxyState: group.mergedProxyState,
        }),
      ];
    });
}

/**
 * Read-only preview. Groups are immutable and their IDs derive only from the
 * merge properties, so an apply can prove the reviewed groups against the head.
 */
export function reviewNamedCollectionLotMerge(
  connection: DatabaseConnection,
  collectionIdInput: string,
  nameSource: DatabaseConnection = connection,
): NamedCollectionLotMergeReview {
  const collectionId = namedCollectionIdSchema.parse(collectionIdInput);
  assertMergeSupported(connection);
  const scope = mergeScope(connection, collectionId);
  const groups = Object.freeze(readGroups(connection, scope, nameSource));
  return Object.freeze({
    collectionId,
    displayName: scope.displayName,
    activeSnapshotId: scope.activeSnapshotId,
    groups,
  });
}

function invalid(detail: string): never {
  throw new CollectionStoreError(detail, "named-collection-lot-merge-invalid");
}

function normalizeSelections(input: readonly NamedCollectionLotMergeSelection[]): NamedCollectionLotMergeSelection[] {
  if (!Array.isArray(input) || input.length === 0) invalid("Select at least one reviewed card group to merge.");
  const groupIds = new Set<string>();
  const lotIds = new Set<string>();
  let totalQuantity = 0;
  return input.map((selection) => {
    if (!selection || typeof selection !== "object") invalid("A reviewed card group is required.");
    if (typeof selection.groupId !== "string" || selection.groupId.length < 1 || selection.groupId.length > 100)
      invalid("A reviewed card group ID is invalid.");
    if (groupIds.has(selection.groupId)) invalid(`Card group ${selection.groupId} appears more than once.`);
    groupIds.add(selection.groupId);
    if (
      !Number.isSafeInteger(selection.quantity) ||
      selection.quantity < 1 ||
      selection.quantity > MAXIMUM_MERGED_QUANTITY
    )
      invalid("A merged card total must be a whole number from 1 through 1,000,000.");
    totalQuantity += selection.quantity;
    if (!Number.isSafeInteger(totalQuantity)) invalid("Merged card totals are outside the safe integer range.");
    if (!Array.isArray(selection.lotIds) || selection.lotIds.length < 2)
      invalid("A merged card group requires at least two reviewed lots.");
    const reviewedLots = selection.lotIds.map((lotId: string) => {
      const parsed = uuidSchema.safeParse(lotId);
      if (!parsed.success) invalid("A reviewed lot ID is invalid.");
      const normalized = parsed.data;
      if (lotIds.has(normalized)) invalid(`Lot ${normalized} appears more than once in the merge.`);
      lotIds.add(normalized);
      return normalized;
    });
    return Object.freeze({
      groupId: selection.groupId,
      lotIds: Object.freeze(reviewedLots.sort()),
      quantity: selection.quantity,
    });
  });
}

function sameLotIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((lotId, index) => lotId === right[index]);
}

function assertNoForeignKeyFailures(connection: DatabaseConnection): void {
  if ((connection.sqlite.pragma("foreign_key_check") as unknown[]).length > 0)
    throw new Error("Binder card merge transaction violated foreign keys.");
}

/**
 * One success snapshot of the binder, holding one explicit manual lot per
 * reviewed group. Previous snapshots, original lots and import rows stay
 * untouched, so undo returns to the reviewed state.
 */
export function applyNamedCollectionLotMerge(
  connection: DatabaseConnection,
  options: ApplyNamedCollectionLotMergeOptions,
  nameSource: DatabaseConnection = connection,
): NamedCollectionLotMergeResult {
  assertMergeSupported(connection);
  const collectionId = namedCollectionIdSchema.parse(options.collectionId);
  const expectedActiveSnapshotId = options.expectedActiveSnapshotId;
  if (
    typeof expectedActiveSnapshotId !== "string" ||
    expectedActiveSnapshotId.length < 1 ||
    expectedActiveSnapshotId.length > 200
  )
    invalid("The reviewed binder head is invalid.");
  const mergedAt = timestampSchema.parse(options.mergedAt ?? new Date().toISOString());
  const selections = normalizeSelections(options.groups);

  const apply = connection.sqlite.transaction(() => {
    const scope = mergeScope(connection, collectionId);
    if (scope.activeSnapshotId !== expectedActiveSnapshotId)
      throw new CollectionStoreError(
        "The binder changed since it was reviewed. Review the merge again.",
        "named-collection-lot-merge-stale",
      );
    const currentGroups = new Map(readGroups(connection, scope, nameSource).map((group) => [group.groupId, group]));
    for (const selection of selections) {
      const current = currentGroups.get(selection.groupId);
      if (!current || current.quantity !== selection.quantity || !sameLotIds(current.lotIds, selection.lotIds))
        throw new CollectionStoreError(
          "The reviewed card groups changed. Review the merge again.",
          "named-collection-lot-merge-stale",
        );
    }

    const mergedLotIds = JSON.stringify(selections.flatMap((selection) => selection.lotIds));
    const snapshotId = randomUUID();
    connection.sqlite
      .prepare(`
        INSERT INTO collection_snapshots (
          id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at
        ) VALUES (?, ?, ?, NULL, 'manual-edit', ?)
      `)
      .run(snapshotId, scope.sourceNamespace, scope.activeSnapshotId, mergedAt);
    connection.sqlite
      .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
        SELECT ?, inventory_lot_id FROM collection_snapshot_lots
        WHERE snapshot_id = ? AND inventory_lot_id NOT IN (SELECT value FROM json_each(?))
      `)
      .run(snapshotId, scope.activeSnapshotId, mergedLotIds);

    // A known "no" survives only when every merged copy has it; otherwise the mark is unknown.
    const marks = hasInventoryLotFlags(connection.sqlite) ? inventoryLotMarks : [];
    const insertMergedLot = connection.sqlite.prepare(`
      WITH copies AS (
        SELECT ${lotMarksSql("lot", connection.sqlite)} FROM inventory_lots lot
        WHERE lot.id IN (SELECT value FROM json_each(?))
      )
      INSERT INTO inventory_lots (
        id, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, import_batch_id, import_row_ordinal,
        purchase_price_amount, purchase_price_currency, acquired_at, created_at, merged_proxy_state
        ${marks.map((mark) => `, ${mark}`).join("")}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, NULL, NULL, ?, ?, ?, ?, ?
        ${marks.map((mark) => `, (SELECT CASE WHEN count(${mark}) = count(*) THEN max(${mark}) END FROM copies)`).join("")})
    `);
    const insertMember = connection.sqlite.prepare(
      "INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)",
    );
    const applied = selections.map((selection): AppliedNamedCollectionLotMergeGroup => {
      const group = currentGroups.get(selection.groupId)!;
      const mergedLotId = randomUUID();
      insertMergedLot.run(
        JSON.stringify(group.lotIds),
        mergedLotId,
        group.oracleId,
        group.printingId,
        group.finish,
        group.condition,
        group.language,
        group.quantity,
        scope.sourceNamespace,
        group.purchasePriceAmount,
        group.purchasePriceCurrency,
        group.acquiredAt,
        mergedAt,
        group.mergedProxyState,
      );
      insertMember.run(snapshotId, mergedLotId);
      return Object.freeze({
        groupId: group.groupId,
        lotIds: group.lotIds,
        mergedLotId,
        quantity: group.quantity,
        displayName: group.displayName,
      });
    });

    connection.sqlite
      .prepare(`
        INSERT INTO collection_source_heads (source_namespace, active_snapshot_id) VALUES (?, ?)
        ON CONFLICT (source_namespace) DO UPDATE SET active_snapshot_id = excluded.active_snapshot_id
      `)
      .run(scope.sourceNamespace, snapshotId);
    connection.sqlite
      .prepare("UPDATE collection_sources SET updated_at = ? WHERE namespace = ?")
      .run(mergedAt, scope.sourceNamespace);
    assertNoForeignKeyFailures(connection);
    return Object.freeze({
      collectionId,
      previousSnapshotId: scope.activeSnapshotId,
      snapshotId,
      groups: Object.freeze(applied),
      timestamp: mergedAt,
    });
  });
  return apply.immediate();
}

/**
 * The reviewed preview is immutable and the apply re-runs the same reads inside
 * the controlled write transaction. The API-sealing write binding remains the
 * caller's job, matching the other prepared collection stores.
 */
export function prepareNamedCollectionLotMergeForCatalogWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionLotMergeOptions,
): {
  readonly reviewed: NamedCollectionLotMergeReview;
  apply(user: DatabaseConnection): NamedCollectionLotMergeResult;
} {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly)
    throw new Error("Expected a verified readonly catalog lease");
  const reviewed = reviewNamedCollectionLotMerge(catalog, options.collectionId);
  if (reviewed.activeSnapshotId !== options.expectedActiveSnapshotId)
    throw new CollectionStoreError(
      "The binder changed since it was reviewed. Review the merge again.",
      "named-collection-lot-merge-stale",
    );
  const input = Object.freeze({
    ...options,
    groups: Object.freeze(
      options.groups.map((group) => Object.freeze({ ...group, lotIds: Object.freeze([...group.lotIds]) })),
    ),
  });
  return Object.freeze({
    reviewed,
    apply(user: DatabaseConnection): NamedCollectionLotMergeResult {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog)
        throw new Error("Prepared binder card merge requires its exact catalog user-write context");
      return applyNamedCollectionLotMerge(user, input, catalog);
    },
  });
}
