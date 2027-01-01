import { exportFileBase, type WishlistDocument, type WishlistItem } from "@mtg-tool/shared";
import { CSV_TEXT_ENCODING, csvField, encodeCsvText } from "./csv-text.js";

/** Catalog label for a preferred printing; absent means unknown and is exported blank, never guessed. */
export type WishlistPrintingLabels = ReadonlyMap<string, { setCode: string; collectorNumber: string }>;

export interface WishlistExport {
  format: "wishlist-text" | "wishlist-csv";
  filename: string;
  rows: number;
  quantity: number;
  content: string;
}

const csvHeaders = ["quantity", "name", "set_code", "collector_number", "finish", "note", "text_encoding"] as const;

const sorted = (document: WishlistDocument): WishlistItem[] =>
  [...document.items].sort((a, b) => a.name.localeCompare(b.name) || a.itemId.localeCompare(b.itemId));
const totals = (items: WishlistItem[]) => items.reduce((sum, item) => sum + item.quantity, 0);
/** One line per entry: a line break in a name or note becomes a space. */
const oneLine = (value: string) => value.replace(/[\r\n\v\f\u0085\u2028\u2029]+/gu, " ").trim();

/** Readable list for pasting into a store's bulk-buy box or sharing: "3 Sol Ring", one entry per line. */
export function exportWishlistText(
  document: WishlistDocument,
  labels: WishlistPrintingLabels = new Map(),
): WishlistExport {
  const items = sorted(document);
  const lines = items.map((item) => {
    const label = item.printingId === null ? undefined : labels.get(item.printingId);
    return `${item.quantity} ${oneLine(item.name)}${label ? ` (${label.setCode.toUpperCase()}) ${label.collectorNumber}` : ""}`;
  });
  return {
    format: "wishlist-text",
    filename: `${exportFileBase(document.name, "wishlist")}.txt`,
    rows: items.length,
    quantity: totals(items),
    content: lines.length ? `${lines.join("\n")}\n` : "",
  };
}

/** Spreadsheet-safe CSV for buying. Text cells are protected against formula injection like collection exports. */
export function exportWishlistCsv(
  document: WishlistDocument,
  labels: WishlistPrintingLabels = new Map(),
): WishlistExport {
  const items = sorted(document);
  const rows = items.map((item) => {
    const label = item.printingId === null ? undefined : labels.get(item.printingId);
    return [
      String(item.quantity),
      encodeCsvText(oneLine(item.name)),
      encodeCsvText(label?.setCode ?? ""),
      encodeCsvText(label?.collectorNumber ?? ""),
      item.finish ?? "",
      encodeCsvText(oneLine(item.note)),
      CSV_TEXT_ENCODING,
    ]
      .map(csvField)
      .join(",");
  });
  return {
    format: "wishlist-csv",
    filename: `${exportFileBase(document.name, "wishlist")}.csv`,
    rows: items.length,
    quantity: totals(items),
    content: `${[csvHeaders.join(","), ...rows].join("\r\n")}\r\n`,
  };
}
