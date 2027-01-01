import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { type DatabaseConnection, openDatabase } from "./database.js";

/**
 * Compact, append-only price history in its own SQLite file beside the catalog.
 * Prices cannot be backfilled, so this file is irreplaceable user history and is
 * deliberately not part of the replaceable catalog generation or the main schema.
 *
 * Encoding: one row per *change* of a (printing, series) price. A series is a
 * currency + finish. A row's value holds until the next row, and a NULL value is
 * an explicit "unknown from this day" (price removed or printing left the feed).
 * A series that was never known has no rows. Unknown is never stored as zero.
 */
export const PRICE_HISTORY_FILENAME = "price-history.sqlite";
const SCHEMA_VERSION = 1;

export type PriceHistoryCurrency = "USD" | "EUR";
export type PriceHistoryFinish = "nonfoil" | "foil" | "etched";

// The index is the stored series code; append only, never reorder.
const SERIES: ReadonlyArray<readonly [PriceHistoryCurrency, PriceHistoryFinish]> = [
  ["USD", "nonfoil"],
  ["USD", "foil"],
  ["USD", "etched"],
  ["EUR", "nonfoil"],
  ["EUR", "foil"],
];

export function priceSeriesCode(currency: string, finish: string): number | undefined {
  const index = SERIES.findIndex(([c, f]) => c === currency && f === finish);
  return index < 0 ? undefined : index;
}

export function defaultPriceHistoryPath(main: DatabaseConnection): string | undefined {
  const name = main.sqlite.name;
  return name && name !== ":memory:" ? join(dirname(name), PRICE_HISTORY_FILENAME) : undefined;
}

export function openPriceHistory(path: string, options: { readonly?: boolean } = {}): DatabaseConnection {
  if (!options.readonly && path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const connection = openDatabase(path, options.readonly ? { readonly: true, fileMustExist: true } : {});
  if (!options.readonly) {
    const version = connection.sqlite.pragma("user_version", { simple: true }) as number;
    if (version > SCHEMA_VERSION) {
      connection.close();
      throw new Error(`Price history schema ${version} is newer than this application supports.`);
    }
    if (version < SCHEMA_VERSION) {
      connection.sqlite.exec(`
        CREATE TABLE IF NOT EXISTS ph_printing (
          id INTEGER PRIMARY KEY,
          printing_id TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS ph_price (
          printing INTEGER NOT NULL,
          series INTEGER NOT NULL,
          day INTEGER NOT NULL,
          cents INTEGER,
          PRIMARY KEY (printing, series, day)
        ) WITHOUT ROWID;
        -- Latest value per series so a capture reads O(series), not the whole history. Rebuildable from ph_price.
        CREATE TABLE IF NOT EXISTS ph_latest (
          printing INTEGER NOT NULL,
          series INTEGER NOT NULL,
          cents INTEGER,
          PRIMARY KEY (printing, series)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS ph_capture (
          day INTEGER PRIMARY KEY,
          captured_at TEXT NOT NULL,
          source_snapshot_id TEXT,
          observed_series INTEGER NOT NULL,
          changed_rows INTEGER NOT NULL
        );
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    }
  }
  return connection;
}

export interface PriceObservationInput {
  printingId: string;
  finish: string;
  currency: string;
  /** Exact decimal text such as "12.34"; anything unparsable counts as unknown. */
  amount: string | null | undefined;
}

export interface PriceCaptureReport {
  status: "captured" | "skipped";
  day: string;
  reason?: "day-already-captured-or-older";
  observedSeries: number;
  changedRows: number;
  becameUnknown: number;
  invalidAmounts: number;
}

const DAY_MS = 86_400_000;
const dayNumber = (isoDay: string): number => Math.floor(Date.parse(`${isoDay}T00:00:00Z`) / DAY_MS);
const dayText = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** "12.34" -> 1234. Scryfall prices carry at most two decimals; anything else is rejected. */
export function amountToCents(amount: string): number | undefined {
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(amount);
  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : undefined;
}

export function centsToAmount(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

/**
 * Records one day's observations. Idempotent per day and monotonic: a day that is
 * not newer than the latest capture is skipped, so a re-run or a late replay can
 * never rewrite or interleave history. Printings missing from `observations`
 * (or with no amount) that previously had a price get one NULL row.
 */
export function capturePriceHistory(
  history: DatabaseConnection,
  input: {
    day: string;
    capturedAt: string;
    sourceSnapshotId: string | null;
    observations: Iterable<PriceObservationInput>;
  },
): PriceCaptureReport {
  const day = dayNumber(input.day);
  if (!Number.isSafeInteger(day)) throw new Error("Price history day must be a YYYY-MM-DD date.");
  const sqlite = history.sqlite;
  return sqlite
    .transaction((): PriceCaptureReport => {
      const latestDay = (sqlite.prepare("SELECT max(day) day FROM ph_capture").get() as { day: number | null }).day;
      if (latestDay !== null && day <= latestDay) {
        return {
          status: "skipped",
          day: input.day,
          reason: "day-already-captured-or-older",
          observedSeries: 0,
          changedRows: 0,
          becameUnknown: 0,
          invalidAmounts: 0,
        };
      }
      const ids = new Map<string, number>();
      for (const row of sqlite.prepare("SELECT id, printing_id FROM ph_printing").iterate() as Iterable<{
        id: number;
        printing_id: string;
      }>)
        ids.set(row.printing_id, row.id);
      // Key = printing * 8 + series (series < 8); value = latest cents or null.
      const latest = new Map<number, number | null>();
      for (const row of sqlite.prepare("SELECT printing, series, cents FROM ph_latest").iterate() as Iterable<{
        printing: number;
        series: number;
        cents: number | null;
      }>) {
        latest.set(row.printing * 8 + row.series, row.cents);
      }

      const insertPrinting = sqlite.prepare("INSERT INTO ph_printing (printing_id) VALUES (?)");
      const insertPrice = sqlite.prepare("INSERT INTO ph_price (printing, series, day, cents) VALUES (?, ?, ?, ?)");
      const upsertLatest = sqlite.prepare(
        "INSERT INTO ph_latest (printing, series, cents) VALUES (?, ?, ?) ON CONFLICT (printing, series) DO UPDATE SET cents = excluded.cents",
      );
      const seen = new Set<number>();
      let changedRows = 0;
      let becameUnknown = 0;
      let invalidAmounts = 0;
      for (const observation of input.observations) {
        const series = priceSeriesCode(observation.currency, observation.finish);
        if (series === undefined || observation.amount == null) continue;
        const cents = amountToCents(observation.amount);
        if (cents === undefined) {
          invalidAmounts += 1;
          continue;
        }
        let printing = ids.get(observation.printingId);
        if (printing === undefined) {
          printing = Number(insertPrinting.run(observation.printingId).lastInsertRowid);
          ids.set(observation.printingId, printing);
        }
        const key = printing * 8 + series;
        seen.add(key);
        if (latest.get(key) !== cents) {
          insertPrice.run(printing, series, day, cents);
          upsertLatest.run(printing, series, cents);
          latest.set(key, cents);
          changedRows += 1;
        }
      }
      for (const [key, cents] of latest) {
        if (cents !== null && !seen.has(key)) {
          insertPrice.run(Math.floor(key / 8), key % 8, day, null);
          upsertLatest.run(Math.floor(key / 8), key % 8, null);
          changedRows += 1;
          becameUnknown += 1;
        }
      }
      sqlite
        .prepare(
          "INSERT INTO ph_capture (day, captured_at, source_snapshot_id, observed_series, changed_rows) VALUES (?, ?, ?, ?, ?)",
        )
        .run(day, input.capturedAt, input.sourceSnapshotId, seen.size, changedRows);
      return {
        status: "captured",
        day: input.day,
        observedSeries: seen.size,
        changedRows,
        becameUnknown,
        invalidAmounts,
      };
    })
    .immediate();
}

/** Captures the prices of a staged catalog database (the refresh pipeline's own staging file). */
export function capturePriceHistoryFromStaging(
  history: DatabaseConnection,
  stagingDatabasePath: string,
  input: { day: string; capturedAt: string; sourceSnapshotId: string | null },
): PriceCaptureReport {
  const staging = openDatabase(stagingDatabasePath, { readonly: true, fileMustExist: true });
  try {
    const statement = staging.sqlite.prepare(`
      SELECT printing_id printingId, finish, currency, amount_text amount
      FROM price_observations WHERE amount_state = 'known' AND provider = 'scryfall'
    `);
    // Lazy: an iterator started but never consumed (a skipped day) keeps the staging file open on Windows.
    const rows: Iterable<PriceObservationInput> = {
      [Symbol.iterator]: () => statement.iterate() as Iterator<PriceObservationInput>,
    };
    return capturePriceHistory(history, { ...input, observations: rows });
  } finally {
    staging.close();
  }
}

export interface PriceTrendPoint {
  day: string;
  /** Exact decimal text, or null when the price was unknown that day. */
  amount: string | null;
}

interface WindowInput {
  /** Number of most recent capture days to return; default 90. */
  days?: number;
}

function captureDays(history: DatabaseConnection, days: number | undefined): number[] {
  const limit = Math.min(Math.max(Math.trunc(days ?? 90), 1), 3650);
  return (
    history.sqlite.prepare("SELECT day FROM ph_capture ORDER BY day DESC LIMIT ?").all(limit) as { day: number }[]
  )
    .map((row) => row.day)
    .reverse();
}

/** Value of a series on each requested day: the latest change row at or before it. */
function sweepSeries(
  rows: ReadonlyArray<{ day: number; cents: number | null }>,
  days: readonly number[],
): (number | null)[] {
  let index = -1;
  return days.map((day) => {
    while (index + 1 < rows.length && rows[index + 1]!.day <= day) index += 1;
    return index < 0 ? null : rows[index]!.cents;
  });
}

export function readPrintingPriceTrend(
  history: DatabaseConnection,
  query: { printingId: string; finish: string; currency: string } & WindowInput,
): { currency: string; finish: string; points: PriceTrendPoint[] } {
  const series = priceSeriesCode(query.currency, query.finish);
  const days = captureDays(history, query.days);
  const printing = history.sqlite.prepare("SELECT id FROM ph_printing WHERE printing_id = ?").get(query.printingId) as
    | { id: number }
    | undefined;
  const rows =
    series === undefined || !printing
      ? []
      : (history.sqlite
          .prepare("SELECT day, cents FROM ph_price WHERE printing = ? AND series = ? ORDER BY day")
          .all(printing.id, series) as { day: number; cents: number | null }[]);
  const values = sweepSeries(rows, days);
  return {
    currency: query.currency,
    finish: query.finish,
    points: days.map((day, i) => ({
      day: dayText(day),
      amount: values[i] === null ? null : centsToAmount(values[i]!),
    })),
  };
}

/** The newest capture day and the comparison day a week before it, when both are usable. */
function weekChangeDays(history: DatabaseConnection, now: Date): { latest: number; then: number } | null {
  const days = captureDays(history, 9);
  const latest = days.at(-1);
  if (latest === undefined || Math.floor(now.getTime() / DAY_MS) - latest > 2) return null;
  const then = [7, 6, 8].map((age) => latest - age).find((day) => days.includes(day));
  return then === undefined ? null : { latest, then };
}

/**
 * Change in cents over the last week for the given copies, at then-prices and now-prices.
 * Only copies priced on both days count, so a card that gains or loses its price is not a change.
 * Null without a capture from today or the last two days and one 6 to 8 days before it.
 */
export function readCollectionWeekChange(
  history: DatabaseConnection,
  query: { lots: ReadonlyArray<{ printingId: string | null; finish: string | null; quantity: number }>; now: Date },
): number | null {
  const window = weekChangeDays(history, query.now);
  if (!window) return null;
  const idOf = history.sqlite.prepare("SELECT id FROM ph_printing WHERE printing_id = ?").pluck();
  const priceAt = history.sqlite
    .prepare("SELECT cents FROM ph_price WHERE printing = ? AND series = ? AND day <= ? ORDER BY day DESC LIMIT 1")
    .pluck();
  let change: number | null = null;
  for (const lot of query.lots) {
    const series = lot.finish ? priceSeriesCode("USD", lot.finish) : undefined;
    const printing = lot.printingId ? idOf.get(lot.printingId) : undefined;
    if (series === undefined || printing === undefined) continue;
    const before = priceAt.get(printing, series, window.then) as number | null | undefined;
    const after = priceAt.get(printing, series, window.latest) as number | null | undefined;
    if (before == null || after == null) continue;
    change = (change ?? 0) + (after - before) * lot.quantity;
  }
  return change;
}

export interface OwnedPriceChange {
  printingId: string;
  finish: string;
  /** Exact decimal USD price of one copy on the newest capture day. */
  price: string;
  /** Exact decimal USD change of one copy, negative for a fall. */
  change: string;
}

export interface OwnedPriceChanges {
  asOf: string | null;
  since: string | null;
  changes: OwnedPriceChange[];
}

/**
 * Newest capture day and the capture day closest to a week before it, from 3 to 30 days earlier
 * (the older day on a tie).
 */
function ownedChangeDays(history: DatabaseConnection): { latest: number; then: number } | null {
  const days = captureDays(history, 31);
  const latest = days.at(-1);
  if (latest === undefined) return null;
  let then: number | undefined;
  let offset = Infinity;
  for (const day of days) {
    const age = latest - day;
    if (age < 3 || age > 30) continue;
    const distance = Math.abs(age - 7);
    if (distance < offset) {
      offset = distance;
      then = day;
    }
  }
  return then === undefined ? null : { latest, then };
}

/**
 * One-copy USD price changes for distinct owned printing and finish pairs from the newest capture day
 * against the capture day closest to 7 days before it, from 3 to 30 days earlier (older on a tie).
 * Each pair counts once, only pairs priced on both days with a non-zero change appear, and the biggest
 * moves come first.
 */
export function readOwnedPriceChanges(
  history: DatabaseConnection,
  query: {
    copies: ReadonlyArray<{ printingId: string | null; finish: string | null }>;
    limit: number;
  },
): OwnedPriceChanges {
  const window = ownedChangeDays(history);
  if (!window) return { asOf: null, since: null, changes: [] };
  const seen = new Set<string>();
  const copies: Array<{ printingId: string; finish: string; series: number }> = [];
  for (const copy of query.copies) {
    if (!copy.printingId || !copy.finish) continue;
    const key = `${copy.printingId}\u0000${copy.finish}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const series = priceSeriesCode("USD", copy.finish);
    if (series === undefined) continue;
    copies.push({ printingId: copy.printingId, finish: copy.finish, series });
  }
  const ranked: Array<OwnedPriceChange & { cents: number }> = [];
  if (copies.length > 0) {
    const rows = history.sqlite
      .prepare(`
        SELECT p.printing_id AS printingId, j.finish AS finish,
          (SELECT cents FROM ph_price WHERE printing = p.id AND series = j.series AND day <= ?
            ORDER BY day DESC LIMIT 1) AS before,
          (SELECT cents FROM ph_price WHERE printing = p.id AND series = j.series AND day <= ?
            ORDER BY day DESC LIMIT 1) AS after
        FROM (
          SELECT json_extract(value, '$.printingId') AS printingId,
            json_extract(value, '$.finish') AS finish,
            json_extract(value, '$.series') AS series
          FROM json_each(?)
        ) j
        JOIN ph_printing p ON p.printing_id = j.printingId
      `)
      .all(window.then, window.latest, JSON.stringify(copies)) as Array<{
      printingId: string;
      finish: string;
      before: number | null;
      after: number | null;
    }>;
    for (const row of rows) {
      if (row.before == null || row.after == null) continue;
      const cents = row.after - row.before;
      if (cents === 0) continue;
      ranked.push({
        printingId: row.printingId,
        finish: row.finish,
        price: centsToAmount(row.after),
        change: centsToAmount(cents),
        cents,
      });
    }
  }
  ranked.sort(
    (left, right) =>
      Math.abs(right.cents) - Math.abs(left.cents) ||
      left.printingId.localeCompare(right.printingId) ||
      left.finish.localeCompare(right.finish),
  );
  return {
    asOf: dayText(window.latest),
    since: dayText(window.then),
    changes: ranked.slice(0, Math.max(0, Math.trunc(query.limit))).map(({ cents: _cents, ...change }) => change),
  };
}

export interface CollectionValuePoint {
  day: string;
  /** Exact decimal sum of the known prices only. */
  knownValue: string;
  pricedCopies: number;
  /** Copies with no known price that day; their value is unknown, not zero. */
  unpricedCopies: number;
}

export function readCollectionValueTrend(
  history: DatabaseConnection,
  query: {
    currency: string;
    lots: ReadonlyArray<{ printingId?: string; finish?: string; quantity: number }>;
  } & WindowInput,
): { currency: string; points: CollectionValuePoint[] } {
  const days = captureDays(history, query.days);
  const totals = days.map(() => ({ cents: 0, priced: 0, unpriced: 0 }));
  const grouped = new Map<string, { printingId: string; finish: string; quantity: number }>();
  let unidentified = 0;
  for (const lot of query.lots) {
    if (!lot.printingId || !lot.finish) unidentified += lot.quantity;
    else {
      const key = `${lot.printingId}|${lot.finish}`;
      const entry = grouped.get(key);
      if (entry) entry.quantity += lot.quantity;
      else grouped.set(key, { printingId: lot.printingId, finish: lot.finish, quantity: lot.quantity });
    }
  }
  const idOf = history.sqlite.prepare("SELECT id FROM ph_printing WHERE printing_id = ?");
  const rowsOf = history.sqlite.prepare(
    "SELECT day, cents FROM ph_price WHERE printing = ? AND series = ? ORDER BY day",
  );
  for (const entry of grouped.values()) {
    const series = priceSeriesCode(query.currency, entry.finish);
    const printing = idOf.get(entry.printingId) as { id: number } | undefined;
    const rows =
      series === undefined || !printing
        ? []
        : (rowsOf.all(printing.id, series) as { day: number; cents: number | null }[]);
    sweepSeries(rows, days).forEach((cents, i) => {
      const total = totals[i]!;
      if (cents === null) total.unpriced += entry.quantity;
      else {
        total.cents += cents * entry.quantity;
        total.priced += entry.quantity;
      }
    });
  }
  return {
    currency: query.currency,
    points: days.map((day, i) => ({
      day: dayText(day),
      knownValue: centsToAmount(totals[i]!.cents),
      pricedCopies: totals[i]!.priced,
      unpricedCopies: totals[i]!.unpriced + unidentified,
    })),
  };
}
