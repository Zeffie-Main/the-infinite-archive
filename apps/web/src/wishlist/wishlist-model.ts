import type { WishlistItem, WishlistResponse, WishlistSummary } from "@mtg-tool/shared";
import { formatMoney } from "../shared/formatting.js";

/** The printing line for a row: the chosen printing and finish, or plainly "any". */
export function printingSummary(item: WishlistItem, labels: WishlistResponse["printingLabels"]): string {
  const label = item.printingId === null ? undefined : labels[item.printingId];
  const where =
    item.printingId === null
      ? "Any printing"
      : label
        ? `${label.setCode.toUpperCase()} ${label.collectorNumber}`
        : "A specific printing";
  return item.finish === null ? where : `${where} · ${item.finish}`;
}

export const wishlistCards = ({ copies }: Pick<WishlistSummary, "copies">) =>
  `${copies.toLocaleString("en-US")} ${copies === 1 ? "card" : "cards"}`;

/** What is known about the price, never a made-up 0. */
export function wishlistValue({ entries, value }: Pick<WishlistSummary, "entries" | "value">): string {
  const known = value.amount === null ? "" : formatMoney(value.amount, value.currency);
  if (!value.unknownPrices) return known || (entries ? "Price unknown" : formatMoney("0", value.currency));
  return known ? `${known} · some prices unknown` : value.unknownPrices === 1 ? "Price unknown" : "Prices unknown";
}
