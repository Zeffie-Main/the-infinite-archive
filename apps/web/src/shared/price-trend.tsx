import { formatMoney, formatShortDateInText } from "./formatting.js";

export type TrendPoint = { day: string; amount: string | null };
export type TrendSegment = Array<{ x: number; y: number }>;
export interface TrendBox {
  width: number;
  top: number;
  height: number;
  flat: number;
}

const toCents = (amount: string): number | null => {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!match) return null;
  const fraction = (match[2] ?? "").padEnd(3, "0");
  const cents = Number(match[1]) * 100 + Number(fraction.slice(0, 2));
  return fraction[2]! >= "5" ? cents + 1 : cents;
};

/** One run per stretch of known days, so an unknown day leaves a gap in the line. */
export function trendSegments(values: ReadonlyArray<number | null>, box: TrendBox): TrendSegment[] {
  const known = values.filter((value): value is number => value !== null);
  if (known.length < 2) return [];
  const low = Math.min(...known);
  const high = Math.max(...known);
  const xOf = (index: number) => (values.length <= 1 ? 0 : (index / (values.length - 1)) * box.width);
  const yOf = (value: number) => (high === low ? box.flat : box.top - ((value - low) / (high - low)) * box.height);
  const segments: TrendSegment[] = [];
  let current: TrendSegment | null = null;
  values.forEach((value, index) => {
    if (value === null) {
      current = null;
      return;
    }
    if (!current) {
      current = [];
      segments.push(current);
    }
    current.push({ x: xOf(index), y: yOf(value) });
  });
  return segments;
}

/** The change since the first known day and the chart lines for the trend. */
export function summarizeTrend(
  points: readonly TrendPoint[],
  box: TrendBox,
): { text: string; segments: TrendSegment[] } | null {
  const values = points.map((point) => (point.amount === null ? null : toCents(point.amount)));
  const firstIndex = values.findIndex((value) => value !== null);
  let lastIndex = -1;
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (values[index] !== null) {
      lastIndex = index;
      break;
    }
  }
  if (firstIndex < 0 || lastIndex <= firstIndex) return null;
  const first = points[firstIndex]!;
  const firstCents = values[firstIndex]!;
  const lastCents = values[lastIndex]!;
  if (firstCents === null || lastCents === null) return null;
  const change = lastCents - firstCents;
  const since = `since ${formatShortDateInText(first.day) || first.day}`;
  let text: string;
  if (change === 0) text = `No change ${since}`;
  else {
    const amount = formatMoney((Math.abs(change) / 100).toFixed(2), "USD");
    const rounded = Math.round((Math.abs(change) / firstCents) * 100);
    const percent = firstCents === 0 ? "" : rounded === 0 ? " (under 1%)" : ` (${rounded}%)`;
    text = `${change > 0 ? "Up" : "Down"} ${amount}${percent} ${since}`;
  }
  return { text, segments: trendSegments(values, box) };
}

export function TrendChart({
  segments,
  className,
  width,
  height,
  viewBox,
  preserveAspectRatio,
  stretch,
}: {
  segments: readonly TrendSegment[];
  className: string;
  width?: number;
  height?: number;
  viewBox: string;
  preserveAspectRatio?: string;
  stretch?: boolean;
}) {
  return (
    <svg
      className={className}
      width={width}
      height={height}
      viewBox={viewBox}
      preserveAspectRatio={preserveAspectRatio}
      aria-hidden="true"
      focusable="false"
    >
      {segments.map((segment, index) => (
        <polyline
          key={index}
          points={segment.map(({ x, y }) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ")}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="1.5"
          vectorEffect={stretch ? "non-scaling-stroke" : undefined}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}
