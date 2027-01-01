import { type Finish, printingPriceHistoryResponseSchema } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { summarizeTrend, TrendChart } from "../shared/price-trend.js";

type PriceHistory = ReturnType<typeof printingPriceHistoryResponseSchema.parse>;

const priceTrendBox = { width: 96, top: 22, height: 20, flat: 12 };

function readHistory(printingId: string, finish: Finish): Promise<PriceHistory | null> {
  const params = new URLSearchParams({ finish, currency: "USD", days: "90" });
  return readApiJson<unknown>(`/api/price-history/printings/${encodeURIComponent(printingId)}?${params}`)
    .then((body) => parseWire(printingPriceHistoryResponseSchema, body))
    .catch(() => null);
}

/** The price change since the first known day and a small line chart under the shown printing's price. */
export function PriceTrend({ printingId, finish }: { printingId?: string; finish?: Finish | null }) {
  const key = printingId && finish ? `${printingId}|${finish}` : "";
  const [loaded, setLoaded] = useState<{ key: string; history: PriceHistory | null } | null>(null);

  useEffect(() => {
    if (!printingId || !finish) return;
    const requested = `${printingId}|${finish}`;
    let active = true;
    readHistory(printingId, finish).then((history) => {
      if (active) setLoaded({ key: requested, history });
    });
    return () => {
      active = false;
    };
  }, [printingId, finish]);

  const points = key && loaded?.key === key && loaded.history ? loaded.history.points : undefined;
  const latest = points?.at(-1);
  const trend = points && latest && latest.amount !== null ? summarizeTrend(points, priceTrendBox) : null;
  if (!trend) return null;

  return (
    <p className="card-view-trend">
      <TrendChart
        className="card-view-trend-chart"
        width={96}
        height={24}
        viewBox="0 0 96 24"
        segments={trend.segments}
      />
      <span>{trend.text}</span>
    </p>
  );
}
