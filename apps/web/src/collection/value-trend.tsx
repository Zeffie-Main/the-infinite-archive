import { type CollectionValueTrendResponse, collectionValueTrendResponseSchema } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { summarizeTrend, TrendChart } from "../shared/price-trend.js";
import { counted } from "./collection-breakdown.js";

const valueTrendBox = { width: 100, top: 28, height: 24, flat: 16 };

/** The collection or binder value over the last 90 days, above the Breakdown bars. */
export function ValueTrend({
  collectionId,
  hideValues,
  active,
}: {
  collectionId?: string;
  hideValues: boolean;
  active: boolean;
}) {
  const requestKey = hideValues || !active ? null : (collectionId ?? "");
  const [loaded, setLoaded] = useState<{ key: string; points: CollectionValueTrendResponse["points"] } | null>(null);

  useEffect(() => {
    if (requestKey === null) return;
    const key = requestKey;
    const controller = new AbortController();
    setLoaded(null);
    void (async () => {
      try {
        const params = new URLSearchParams({ currency: "USD", days: "90" });
        if (collectionId) params.set("collectionId", collectionId);
        const raw = await readApiJson<unknown>(`/api/price-history/collection?${params}`, {
          signal: controller.signal,
        });
        const body = parseWire(collectionValueTrendResponseSchema, raw);
        if (!controller.signal.aborted) setLoaded({ key, points: body.points });
      } catch {
        // A failed read leaves out only this line.
      }
    })();
    return () => {
      controller.abort();
      setLoaded(null);
    };
  }, [collectionId, requestKey]);

  if (requestKey === null || !loaded || loaded.key !== requestKey) return null;
  const points = loaded.points;
  const trend = summarizeTrend(
    points.map((point) => ({
      day: point.day,
      amount: point.pricedCopies > 0 ? point.knownValue : null,
    })),
    valueTrendBox,
  );
  if (!trend) return null;
  const unpriced = points.at(-1)?.unpricedCopies ?? 0;
  return (
    <div className="collection-value-trend">
      <p className="collection-value-trend__change">{trend.text}</p>
      <TrendChart
        className="collection-value-trend__chart"
        viewBox="0 0 100 32"
        preserveAspectRatio="none"
        stretch
        segments={trend.segments}
      />
      <p className="collection-value-trend__note">Your cards today at each day's price.</p>
      {unpriced > 0 && (
        <p className="collection-value-trend__note">
          {counted(unpriced, "card")} {unpriced === 1 ? "has" : "have"} no price.
        </p>
      )}
    </div>
  );
}
