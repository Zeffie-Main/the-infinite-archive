// Measures price-history storage on a deterministic synthetic ~90k-printing catalog.
// Usage: tsx scripts/price-history-storage-measure.ts [days=365] [printings=90000]
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capturePriceHistory, openPriceHistory } from "../src/price-history.js";
import { openDatabase } from "../src/database.js";

const days = Number(process.argv[2] ?? 365);
const printings = Number(process.argv[3] ?? 90_000);
let seed = 20261025;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const uuid = (i: number) => `${i.toString(16).padStart(8, "0")}-0000-4000-8000-${(i * 7919).toString(16).padStart(12, "0")}`;
const SERIES = [["USD", "nonfoil", 0.85], ["USD", "foil", 0.45], ["USD", "etched", 0.02], ["EUR", "nonfoil", 0.75], ["EUR", "foil", 0.4]] as const;

// Long-tailed prices in cents: most printings are bulk, a few are expensive.
const state: { id: string; series: number; cents: number }[] = [];
for (let p = 0; p < printings; p += 1) {
  const base = Math.max(1, Math.round(Math.exp(Math.log(30) + 1.6 * gaussian())));
  SERIES.forEach(([, , coverage], series) => {
    if (random() < coverage) state.push({ id: uuid(p), series, cents: Math.max(1, Math.round(base * (0.8 + 0.4 * random()))) });
  });
}
function gaussian() { return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()); }
// Daily move chance rises with price; bulk rarely moves, chase cards drift often.
const moveChance = (cents: number) => (cents < 25 ? 0.04 : cents < 200 ? 0.15 : cents < 2000 ? 0.35 : 0.55);

const directory = mkdtempSync(join(tmpdir(), "price-history-measure-"));
const path = join(directory, "price-history.sqlite");
const history = openPriceHistory(path);
let changedTotal = 0;
const started = performance.now();
let lastCaptureMs = 0;
for (let d = 0; d < days; d += 1) {
  const day = new Date(Date.UTC(2026, 0, 1) + d * 86_400_000).toISOString().slice(0, 10);
  for (const s of state) {
    if (random() < moveChance(s.cents)) s.cents = Math.max(1, Math.round(s.cents * (1 + 0.12 * gaussian())) || 1);
  }
  const t = performance.now();
  const report = capturePriceHistory(history, {
    day, capturedAt: `${day}T06:00:00Z`, sourceSnapshotId: null,
    observations: state.map(s => ({ printingId: s.id, finish: SERIES[s.series]![1], currency: SERIES[s.series]![0], amount: `${Math.floor(s.cents / 100)}.${String(s.cents % 100).padStart(2, "0")}` })),
  });
  lastCaptureMs = performance.now() - t;
  changedTotal += report.changedRows;
}
history.sqlite.pragma("wal_checkpoint(TRUNCATE)");
const bytes = statSync(path).size;
const rowCount = (history.sqlite.prepare("SELECT count(*) n FROM ph_price").get() as { n: number }).n;
history.close();

// Baseline: the existing per-refresh price_observations row, one day measured and scaled.
const baselinePath = join(directory, "baseline.sqlite");
const baseline = openDatabase(baselinePath);
baseline.sqlite.exec(`CREATE TABLE price_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, printing_id TEXT NOT NULL, finish TEXT NOT NULL, condition TEXT, currency TEXT, amount_text TEXT, amount_state TEXT NOT NULL, amount_reason TEXT, provider TEXT NOT NULL, basis TEXT NOT NULL, provider_item_id TEXT, purchase_uri TEXT, availability_state TEXT NOT NULL, available INTEGER, availability_reason TEXT, observed_at TEXT NOT NULL, source_snapshot_id TEXT);
  CREATE INDEX price_observations_lookup_idx ON price_observations (printing_id, finish, currency, provider, observed_at);`);
const insert = baseline.sqlite.prepare("INSERT INTO price_observations (printing_id,finish,currency,amount_text,amount_state,provider,basis,availability_state,observed_at,source_snapshot_id) VALUES (?,?,?,?,'known','scryfall','daily-estimate','unknown','2026-01-01T06:00:00.000Z','5f1c3a52-0000-4000-8000-000000000001')");
baseline.sqlite.transaction(() => { for (const s of state) insert.run(s.id, SERIES[s.series]![1], SERIES[s.series]![0], (s.cents / 100).toFixed(2)); })();
baseline.sqlite.pragma("wal_checkpoint(TRUNCATE)");
const baselineDay = statSync(baselinePath).size;
baseline.close();
rmSync(directory, { recursive: true, force: true });

const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
console.log(JSON.stringify({
  printings, series: state.length, days,
  changeRowsTotal: rowCount, avgChangedPerDay: Math.round(changedTotal / days),
  historyFileMB: Number(mb(bytes)), bytesPerRow: Math.round(bytes / rowCount),
  existingRowPerRefreshOneDayMB: Number(mb(baselineDay)), existingProjectedMB: Number(mb(baselineDay * days)),
  reduction: `${(baselineDay * days / bytes).toFixed(1)}x`,
  lastCaptureMs: Math.round(lastCaptureMs), totalMs: Math.round(performance.now() - started),
}, null, 2));
