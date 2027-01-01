import { namedCollectionOverviewBreakdownSchema, namedCollectionOverviewSchema } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { BreakdownChange, counted, toCents, usd } from "../collection/collection-breakdown.js";
import { TrendChart, trendSegments } from "../shared/price-trend.js";
import { useHomeRead } from "./use-home-read.js";

type CollectionSummary = { quantity: number; cents: number | null };
type TrendPoint = { day: string; knownValue: string; pricedCopies: number };
type CollectionData = { summary: CollectionSummary; weekChange: string | null; points: TrendPoint[] };

function summaryFromNamed(
  collections: Array<{ totalQuantity: number; currentValue: { state: string; amount?: string } }>,
): CollectionSummary {
  let quantity = 0;
  let cents = 0;
  let priced = false;
  for (const collection of collections) {
    quantity += collection.totalQuantity;
    if (collection.currentValue.state === "known" && typeof collection.currentValue.amount === "string") {
      priced = true;
      cents += toCents(collection.currentValue.amount);
    }
  }
  return { quantity, cents: priced ? cents : null };
}

function summaryFromLegacy(raw: unknown): CollectionSummary {
  if (!raw || typeof raw !== "object") throw new Error("Collection response is invalid");
  const value = raw as { totalQuantity?: unknown; currentValue?: unknown };
  if (typeof value.totalQuantity !== "number" || !Number.isFinite(value.totalQuantity)) {
    throw new Error("Collection total is invalid");
  }
  const current = value.currentValue as { state?: unknown; amount?: unknown } | undefined;
  const cents =
    current?.state === "known" && typeof current.amount === "string" && Number.isFinite(Number(current.amount))
      ? toCents(current.amount)
      : null;
  return { quantity: value.totalQuantity, cents };
}

async function readSummary(signal: AbortSignal): Promise<CollectionSummary> {
  const raw = await readApiJson<unknown>("/api/collection/named/collections", { signal });
  const overview = parseWire(namedCollectionOverviewSchema, raw);
  if (overview.state === "available") return summaryFromNamed(overview.collections);
  const legacy = await readApiJson<unknown>("/api/collection?offset=0&limit=1", { signal });
  return summaryFromLegacy(legacy);
}

async function readWeekChange(signal: AbortSignal): Promise<string | null> {
  try {
    const raw = await readApiJson<unknown>("/api/collection/named/overview-breakdown", { signal });
    const breakdown = parseWire(namedCollectionOverviewBreakdownSchema, raw);
    return breakdown.state === "available" ? breakdown.weekChange : null;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

function readPoints(raw: unknown): TrendPoint[] {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { points?: unknown }).points)) {
    throw new Error("Collection price history is invalid");
  }
  const points: TrendPoint[] = [];
  for (const item of (raw as { points: unknown[] }).points) {
    if (!item || typeof item !== "object") throw new Error("Collection price history is invalid");
    const point = item as { day?: unknown; knownValue?: unknown; pricedCopies?: unknown };
    if (
      typeof point.day !== "string" ||
      typeof point.knownValue !== "string" ||
      typeof point.pricedCopies !== "number"
    ) {
      throw new Error("Collection price history is invalid");
    }
    points.push({ day: point.day, knownValue: point.knownValue, pricedCopies: point.pricedCopies });
  }
  return points;
}

async function readTrend(signal: AbortSignal): Promise<TrendPoint[]> {
  try {
    return readPoints(await readApiJson<unknown>("/api/price-history/collection", { signal }));
  } catch (error) {
    if (signal.aborted) throw error;
    return [];
  }
}

async function readCollection(hideValues: boolean, signal: AbortSignal): Promise<CollectionData | undefined> {
  const summary = await readSummary(signal);
  if (summary.quantity <= 0) return undefined;
  if (hideValues) return { summary, weekChange: null, points: [] };
  const [weekChange, points] = await Promise.all([readWeekChange(signal), readTrend(signal)]);
  return { summary, weekChange, points };
}

/** The collection total, week change and value line on the Home side column. */
export function CollectionBlock({ hideValues }: { hideValues: boolean }) {
  const data = useHomeRead(`home-collection:${hideValues ? "count" : "full"}`, (signal) =>
    readCollection(hideValues, signal),
  );
  if (!data || data.summary.quantity <= 0) return null;
  const values = data.points.map((point) => {
    if (point.pricedCopies <= 0) return null;
    const cents = toCents(point.knownValue);
    return Number.isFinite(cents) ? cents : null;
  });
  const segments = hideValues ? [] : trendSegments(values, { width: 100, top: 28, height: 24, flat: 16 });
  return (
    <section className="home-block home-collection" aria-labelledby="home-collection-title">
      <div className="home-block-head">
        <h2 id="home-collection-title">Collection</h2>
        <a className="home-link" href="#collection">
          Breakdown
        </a>
      </div>
      {!hideValues && data.summary.cents !== null && <p className="home-collection-total">{usd(data.summary.cents)}</p>}
      <div className="home-collection-meta">
        <span>{counted(data.summary.quantity, "card")}</span>
        {!hideValues && <BreakdownChange weekChange={data.weekChange} hideValues={hideValues} />}
      </div>
      {segments.length > 0 && (
        <TrendChart
          className="home-collection-chart"
          viewBox="0 0 100 32"
          preserveAspectRatio="none"
          stretch
          segments={segments}
        />
      )}
    </section>
  );
}
