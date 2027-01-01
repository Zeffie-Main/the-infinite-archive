import type { TradeRow, TradeSide } from "@mtg-tool/shared";
import { formatMoney } from "../shared/formatting.js";

export type TradeSideKey = "give" | "get";
export type TradePriceLookup = (row: TradeRow) => number | null | undefined;

export const TRADE_MAX_ROWS = 100;
export const TRADE_MAX_QUANTITY = 999;
const TRADE_MAX_PRICE_CENTS = 100_000_000;
export const TRADE_ROW_LIMIT_TEXT = "A side holds 100 different cards.";

export const tradeSideLabel = (side: TradeSideKey) => (side === "give" ? "You give" : "You get");

export function tradeNameProblem(raw: string): string | null {
  const name = raw.trim().normalize("NFC");
  if ([...name].length === 0) return "Enter a trade name.";
  if ([...name].length > 100) return "Use 100 characters or fewer.";
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(name)) return "Remove control characters from the name.";
  return null;
}

export const tradeRowKey = (row: Pick<TradeRow, "printingId" | "finish">) =>
  `${row.printingId.toLowerCase()}:${row.finish}`;

export const formatCents = (cents: number) => formatMoney((cents / 100).toFixed(2), "USD");

export type PriceInput = { kind: "empty" } | { kind: "valid"; cents: number } | { kind: "invalid" };

/** Whole US cents from a price field: up to 1,000,000.00 with at most two decimals, never floating point. */
export function parsePriceInput(raw: string): PriceInput {
  const text = raw.trim();
  if (text === "") return { kind: "empty" };
  if (!/^\d{1,7}(?:\.\d{1,2})?$/u.test(text)) return { kind: "invalid" };
  const [whole, fraction = ""] = text.split(".");
  const cents = Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
  if (!Number.isSafeInteger(cents) || cents > TRADE_MAX_PRICE_CENTS) return { kind: "invalid" };
  return { kind: "valid", cents };
}

export const centsToPriceInput = (cents: number | null) => (cents === null ? "" : (cents / 100).toFixed(2));

/** A catalog decimal amount rounded to whole cents the same way the deck list's money format shows it. */
export function decimalAmountToCents(amount: string): number | null {
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(amount.trim());
  if (!match) return null;
  const whole = BigInt(match[1]!);
  const fraction = match[2] ?? "";
  let cents = whole * 100n + BigInt((fraction + "00").slice(0, 2));
  if (Number(fraction[2] ?? "0") >= 5) cents += 1n;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(cents);
}

export function tradeSideCards(side: TradeSide): number {
  return side.rows.reduce((sum, row) => sum + row.quantity, 0);
}

export function cardCountText(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "card" : "cards"}`;
}

export const tradeCountsText = (giveCount: number, getCount: number) =>
  `${cardCountText(giveCount)} for ${cardCountText(getCount)}`;

export type TradeSideTotals = {
  loading: boolean;
  cents: number;
  unpricedCards: number;
  hasAmount: boolean;
};

export function tradeSideTotals(side: TradeSide, priceOf: TradePriceLookup): TradeSideTotals {
  let cents = side.cashCents ?? 0;
  let priced = false;
  let unpricedCards = 0;
  let loading = false;
  for (const row of side.rows) {
    if (row.customPriceCents !== null) {
      cents += row.customPriceCents * row.quantity;
      priced = true;
      continue;
    }
    const unit = priceOf(row);
    if (unit === undefined) {
      loading = true;
      continue;
    }
    if (unit === null) {
      unpricedCards += row.quantity;
      continue;
    }
    cents += unit * row.quantity;
    priced = true;
  }
  return {
    loading,
    cents,
    unpricedCards,
    hasAmount: (side.cashCents ?? 0) > 0 || priced,
  };
}

export function tradeUnpricedText(cards: number): string {
  return `without ${cards.toLocaleString("en-US")} ${cards === 1 ? "card" : "cards"} that ${
    cards === 1 ? "has" : "have"
  } no price`;
}

export function tradeDifferenceText(giveCents: number, getCents: number): string {
  if (getCents === giveCents) return "Even";
  const difference = Math.abs(getCents - giveCents);
  return getCents > giveCents ? `You get ${formatCents(difference)} more` : `You give ${formatCents(difference)} more`;
}

export function addTradeRow(side: TradeSide, row: TradeRow): TradeSide {
  const key = tradeRowKey(row);
  const existing = side.rows.find((current) => tradeRowKey(current) === key);
  if (existing) {
    if (existing.quantity >= TRADE_MAX_QUANTITY) return side;
    return {
      ...side,
      rows: side.rows.map((current) =>
        current === existing
          ? { ...current, quantity: Math.min(TRADE_MAX_QUANTITY, current.quantity + row.quantity) }
          : current,
      ),
    };
  }
  if (side.rows.length >= TRADE_MAX_ROWS) return side;
  return { ...side, rows: [...side.rows, row] };
}

export function restoreTradeRow(side: TradeSide, row: TradeRow, index: number): TradeSide {
  const key = tradeRowKey(row);
  const existing = side.rows.find((current) => tradeRowKey(current) === key);
  if (existing) {
    return {
      ...side,
      rows: side.rows.map((current) =>
        current === existing
          ? { ...current, quantity: Math.min(TRADE_MAX_QUANTITY, current.quantity + row.quantity) }
          : current,
      ),
    };
  }
  if (side.rows.length >= TRADE_MAX_ROWS) return side;
  const rows = [...side.rows];
  rows.splice(Math.max(0, Math.min(index, rows.length)), 0, row);
  return { ...side, rows };
}

export function setTradeRowQuantity(side: TradeSide, key: string, quantity: number): TradeSide {
  const clamped = Math.max(1, Math.min(TRADE_MAX_QUANTITY, Math.trunc(quantity)));
  return {
    ...side,
    rows: side.rows.map((row) => (tradeRowKey(row) === key ? { ...row, quantity: clamped } : row)),
  };
}

export function setTradeRowCustomPrice(side: TradeSide, key: string, customPriceCents: number | null): TradeSide {
  return {
    ...side,
    rows: side.rows.map((row) => (tradeRowKey(row) === key ? { ...row, customPriceCents } : row)),
  };
}

export function removeTradeRow(side: TradeSide, key: string): TradeSide {
  return { ...side, rows: side.rows.filter((row) => tradeRowKey(row) !== key) };
}

export function setTradeSideCash(side: TradeSide, cashCents: number | null): TradeSide {
  return { ...side, cashCents };
}

export function clearTradeSide(): TradeSide {
  return { rows: [], cashCents: null };
}

/** Swaps a row's printing. A second row with the same printing and finish keeps one row with both quantities. */
export function replaceTradeRow(side: TradeSide, key: string, replacement: TradeRow): TradeSide {
  const old = side.rows.find((row) => tradeRowKey(row) === key);
  if (!old) return side;
  const nextKey = tradeRowKey(replacement);
  if (nextKey === key) return side;
  const duplicate = side.rows.find((row) => row !== old && tradeRowKey(row) === nextKey);
  if (duplicate) {
    return {
      ...side,
      rows: side.rows
        .filter((row) => row !== old)
        .map((row) =>
          row === duplicate ? { ...row, quantity: Math.min(TRADE_MAX_QUANTITY, row.quantity + old.quantity) } : row,
        ),
    };
  }
  return { ...side, rows: side.rows.map((row) => (row === old ? replacement : row)) };
}
