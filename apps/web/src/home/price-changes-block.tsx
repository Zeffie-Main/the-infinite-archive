import { readApiJson } from "../api/client.js";
import { toCents, usd } from "../collection/collection-breakdown.js";
import { formatMoney, formatShortDateInText } from "../shared/formatting.js";
import { useHomeRead } from "./use-home-read.js";

type PriceChange = {
  printingId: string;
  setCode: string;
  collectorNumber: string;
  finish: string;
  name: string;
  price: string;
  change: string;
};

type OwnedChanges = {
  asOf: string | null;
  since: string | null;
  changes: PriceChange[];
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL = /^-?\d+\.\d{2}$/;

function readOwnedChanges(raw: unknown): OwnedChanges {
  if (!raw || typeof raw !== "object") throw new Error("Price change response is invalid");
  const value = raw as { asOf?: unknown; since?: unknown; changes?: unknown };
  if (!(value.asOf === null || (typeof value.asOf === "string" && DATE.test(value.asOf)))) {
    throw new Error("Price change asOf is invalid");
  }
  if (!(value.since === null || (typeof value.since === "string" && DATE.test(value.since)))) {
    throw new Error("Price change since is invalid");
  }
  if (!Array.isArray(value.changes)) throw new Error("Price change list is invalid");
  const changes: PriceChange[] = [];
  for (const item of value.changes) {
    if (!item || typeof item !== "object") throw new Error("Price change row is invalid");
    const change = item as Partial<PriceChange>;
    if (
      typeof change.printingId !== "string" ||
      typeof change.setCode !== "string" ||
      typeof change.collectorNumber !== "string" ||
      typeof change.finish !== "string" ||
      typeof change.name !== "string" ||
      typeof change.price !== "string" ||
      typeof change.change !== "string" ||
      !DECIMAL.test(change.price) ||
      !DECIMAL.test(change.change)
    ) {
      throw new Error("Price change row is invalid");
    }
    changes.push(change as PriceChange);
  }
  return { asOf: value.asOf, since: value.since, changes };
}

async function fetchOwnedChanges(signal: AbortSignal): Promise<OwnedChanges> {
  return readOwnedChanges(await readApiJson<unknown>("/api/price-history/owned-changes?limit=6", { signal }));
}

function dayNumber(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return Math.round(time / 86_400_000);
}

function daysBefore(since: string, asOf: string): number | null {
  const earlier = dayNumber(since);
  const later = dayNumber(asOf);
  return earlier === null || later === null ? null : later - earlier;
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function priceChangesHeading(asOf: string, since: string, today: string): string {
  const recent = daysBefore(asOf, today);
  const span = daysBefore(since, asOf);
  if (recent === null || span === null) return "";
  if (recent >= 0 && recent <= 2 && span >= 6 && span <= 8) return "Price changes this week";
  const from = formatShortDateInText(since);
  const to = formatShortDateInText(asOf);
  return from && to ? `Price changes, ${from} to ${to}` : "";
}

/** The largest owned card price changes over the price history's own window. */
export function PriceChangesBlock() {
  const data = useHomeRead("home-price-changes", fetchOwnedChanges);
  if (!data || data.changes.length === 0 || !data.asOf || !data.since) return null;
  const heading = priceChangesHeading(data.asOf, data.since, localDay(new Date()));
  if (!heading) return null;
  return (
    <section className="home-block home-prices" aria-labelledby="home-price-changes-title">
      <div className="home-block-head">
        <h2 id="home-price-changes-title">{heading}</h2>
      </div>
      <ul className="home-row-list">
        {data.changes.map((change) => {
          const cents = toCents(change.change);
          const up = cents > 0;
          const down = cents < 0;
          const sign = up ? "+" : down ? "−" : "";
          const magnitude = usd(Math.abs(cents)).replace("$", "");
          return (
            <li className="home-price-row" key={`${change.printingId}:${change.finish}`}>
              <span className="home-price-name">{change.name}</span>
              <span className="home-price-value">{formatMoney(change.price, "USD")}</span>
              <span
                className={
                  up
                    ? "home-price-change home-change--up"
                    : down
                      ? "home-price-change home-change--down"
                      : "home-price-change"
                }
              >
                {sign}
                {magnitude}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
