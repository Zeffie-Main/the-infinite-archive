import type { Trade, TradeRow } from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { readPrintingPreviewBatch } from "../cards/printing-preview-reader.js";
import type { Variant } from "../shared/types.js";
import { decimalAmountToCents } from "./trade-model.js";

const priceBatchLimit = 100;
const pricesLoadFailed = "Prices could not be loaded.";

type PriceVariant = Variant & { oracleId?: string };

function tradePrintingIds(trade: Trade | null): string[] {
  if (!trade) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const side of [trade.give, trade.get]) {
    for (const row of side.rows) {
      if (seen.has(row.printingId)) continue;
      seen.add(row.printingId);
      ids.push(row.printingId);
    }
  }
  return ids;
}

/** Current USD market prices for every row's exact printing and finish, in batches of at most 100 ids. */
export function useTradePrices(trade: Trade | null) {
  const idsKey = tradePrintingIds(trade).join(",");
  const [cache, setCache] = useState<Map<string, PriceVariant[]>>(() => new Map());
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ids = idsKey ? idsKey.split(",") : [];
    const missing = ids.filter((id) => !cacheRef.current.has(id));
    if (missing.length === 0) {
      setStatus("ready");
      setError("");
      return;
    }
    const controller = new AbortController();
    setStatus("loading");
    setError("");
    void (async () => {
      const nextCache = new Map(cacheRef.current);
      try {
        for (let start = 0; start < missing.length; start += priceBatchLimit) {
          const chunk = missing.slice(start, start + priceBatchLimit);
          const batch = await readPrintingPreviewBatch(chunk, controller.signal);
          if (controller.signal.aborted) return;
          for (const id of chunk) nextCache.set(id, (batch.get(id) ?? []) as PriceVariant[]);
          cacheRef.current = nextCache;
          setCache(new Map(nextCache));
        }
        if (!controller.signal.aborted) setStatus("ready");
      } catch (cause) {
        if (controller.signal.aborted || (cause as Error).name === "AbortError") return;
        setStatus("error");
        setError(pricesLoadFailed);
      }
    })();
    return () => controller.abort();
  }, [idsKey, attempt]);

  const allIds = idsKey ? idsKey.split(",") : [];
  const pending = allIds.some((id) => !cache.has(id));
  const loading = pending && status !== "error";
  const priceOf = (row: TradeRow): number | null | undefined => {
    const variants = cache.get(row.printingId);
    if (!variants) return undefined;
    const variant = variants.find((candidate) => candidate.finish === row.finish);
    if (!variant || variant.comparisonPrice.state !== "known") return null;
    return decimalAmountToCents(variant.comparisonPrice.amount);
  };
  const oracleIdOf = (printingId: string): string | undefined => {
    const variants = cache.get(printingId);
    for (const variant of variants ?? []) {
      if (typeof variant.oracleId === "string" && variant.oracleId) return variant.oracleId;
    }
    return undefined;
  };
  const retry = () => {
    setError("");
    setStatus("loading");
    setAttempt((value) => value + 1);
  };
  return { loading, error, priceOf, oracleIdOf, retry };
}
