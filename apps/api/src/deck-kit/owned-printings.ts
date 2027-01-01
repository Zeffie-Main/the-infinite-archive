import type { DatabaseConnection } from "@mtg-tool/data";
import type { Finish } from "@mtg-tool/shared";

interface OwnedPrintingLot {
  printingId: string;
  finish: Finish | null;
  quantity: number;
}

export interface OwnedPrinting {
  printingId: string;
  finish: Finish | null;
}

const finishOrder: readonly Finish[] = ["nonfoil", "foil", "etched"];

/**
 * #1138: the owned printing and finish a deck-kit pick is saved with. Non-foil
 * is the default: a printing owned non-foil beats one owned
 * only foil or etched, then the most-owned printing wins; within it non-foil
 * beats foil beats etched, so a copy owned both ways is saved non-foil. Lots stay grouped by exact printing,
 * never by card name.
 */
export function pickOwnedPrinting(lots: readonly OwnedPrintingLot[]): OwnedPrinting | null {
  const printings = new Map<string, { quantity: number; finishes: Set<Finish | null> }>();
  for (const lot of lots) {
    if (lot.quantity <= 0) continue;
    const row = printings.get(lot.printingId) ?? { quantity: 0, finishes: new Set<Finish | null>() };
    row.quantity += lot.quantity;
    row.finishes.add(lot.finish);
    printings.set(lot.printingId, row);
  }
  const nonfoil = ({ finishes }: { finishes: Set<Finish | null> }) => (finishes.has("nonfoil") ? 1 : 0);
  const chosen = [...printings].sort(
    ([leftId, left], [rightId, right]) =>
      nonfoil(right) - nonfoil(left) || right.quantity - left.quantity || leftId.localeCompare(rightId),
  )[0];
  if (!chosen) return null;
  const [printingId, { finishes }] = chosen;
  return { printingId, finish: finishOrder.find((finish) => finishes.has(finish)) ?? null };
}

/**
 * Owned printings per Oracle id for one binder source, or every active binder.
 * The scope and lot identity match `readOwnedCountsByOracle`; without a
 * namespace, retired collections are excluded like the owned total.
 */
export function readOwnedPrintings(
  catalog: DatabaseConnection,
  oracleIds: readonly string[],
  sourceNamespace?: string,
): Map<string, OwnedPrinting> {
  const result = new Map<string, OwnedPrinting>();
  if (oracleIds.length === 0) return result;
  const sqlite = catalog.sqlite;
  // Same lot card identity as packages/data/src/lot-card-identity.ts: the stored
  // Oracle id wins, otherwise the registry proves it so a catalog refresh cannot
  // change which card a saved lot is.
  const oracleId = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_printing_identities' AND type='table'")
    .get()
    ? "coalesce(lot.oracle_id,(SELECT registry.oracle_id FROM catalog_printing_identities registry WHERE registry.printing_id=lot.printing_id))"
    : "lot.oracle_id";
  const hasRetirement = Boolean(
    sqlite.prepare("SELECT 1 FROM pragma_table_info('named_collections') WHERE name = 'retired_at'").get(),
  );
  const scope = sourceNamespace
    ? "snapshot.source_namespace = ?"
    : hasRetirement
      ? "(collection.id IS NULL OR collection.retired_at IS NULL)"
      : "1";
  const rows = sqlite
    .prepare(`
      SELECT ${oracleId} AS oracleId, lot.printing_id AS printingId, lot.finish AS finish, lot.quantity AS quantity
      FROM collection_source_heads head
      JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      LEFT JOIN named_collections collection ON collection.source_namespace = snapshot.source_namespace
      WHERE ${scope} AND ${oracleId} IN (SELECT value FROM json_each(?))
        AND lot.printing_id IS NOT NULL
    `)
    .all(...(sourceNamespace ? [sourceNamespace, JSON.stringify(oracleIds)] : [JSON.stringify(oracleIds)])) as Array<{
    oracleId: string | null;
    printingId: string;
    finish: Finish | null;
    quantity: number;
  }>;
  const byOracle = new Map<string, OwnedPrintingLot[]>();
  for (const row of rows) {
    if (!row.oracleId) continue;
    const lots = byOracle.get(row.oracleId) ?? [];
    lots.push({ printingId: row.printingId, finish: row.finish, quantity: row.quantity });
    byOracle.set(row.oracleId, lots);
  }
  for (const [oracle, lots] of byOracle) {
    const picked = pickOwnedPrinting(lots);
    if (picked) result.set(oracle, picked);
  }
  return result;
}
