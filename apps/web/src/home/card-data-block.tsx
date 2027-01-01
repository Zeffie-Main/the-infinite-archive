import {
  backupStatusResponseSchema,
  catalogStatusResponseSchema,
  commanderProfileSetupStatusSchema,
  managedBackupEnrollmentStatusSchema,
} from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { openCardDataSettings } from "../decks/validation-help.js";
import { formatShortDate } from "../shared/formatting.js";
import { useHomeRead } from "./use-home-read.js";

type CardDataDates = {
  cardsAndPrices: string | null;
  bannedList: string | null;
  lastBackup: string | null;
  ruleBookDate: string | null;
};

async function readOptional<T>(path: string, parse: (value: unknown) => T, signal: AbortSignal): Promise<T | null> {
  try {
    return parse(await readApiJson<unknown>(path, { signal }));
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

async function readCardData(signal: AbortSignal): Promise<CardDataDates> {
  const [catalog, profile, backup, managed, ruleBook] = await Promise.all([
    readOptional("/api/catalog/status", (value) => parseWire(catalogStatusResponseSchema, value), signal),
    readOptional(
      "/api/commander-profile/status",
      (value) => parseWire(commanderProfileSetupStatusSchema, value),
      signal,
    ),
    readOptional("/api/system/backup/status", (value) => parseWire(backupStatusResponseSchema, value), signal),
    readOptional(
      "/api/system/backup/managed/status",
      (value) => parseWire(managedBackupEnrollmentStatusSchema, value),
      signal,
    ),
    readOptional(
      "/api/rule-book/status",
      (value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        const record = value as { state?: unknown; effectiveDate?: unknown };
        return record.state === "ready" && typeof record.effectiveDate === "string" ? record.effectiveDate : null;
      },
      signal,
    ),
  ]);
  const completed = backup?.backup.state === "succeeded" ? backup.backup.completedAt : undefined;
  const lastVerified = managed?.supported ? managed.lastVerifiedAt : undefined;
  return {
    cardsAndPrices: catalog?.active?.providerUpdatedAt ?? null,
    bannedList: profile?.active?.effectiveDate ?? null,
    lastBackup: completed ?? lastVerified ?? null,
    ruleBookDate: ruleBook,
  };
}

function DateRow({ label, value }: { label: string; value: string | null }) {
  const text = value ? formatShortDate(value) : "";
  if (!value || !text) return null;
  return (
    <div className="home-data-row">
      <dt>{label}</dt>
      <dd>
        <time dateTime={value}>{text}</time>
      </dd>
    </div>
  );
}

function RuleBookRow({ effectiveDate }: { effectiveDate: string | null }) {
  return (
    <div className="home-data-row">
      <dt>
        <a className="home-link" href="#rule-book">
          Rule book
        </a>
      </dt>
      <dd>
        {effectiveDate ? <time dateTime={effectiveDate}>{formatShortDate(effectiveDate)}</time> : "Not downloaded"}
      </dd>
    </div>
  );
}

/** Card data dates and the button into Settings > Card updates. */
export function CardDataBlock() {
  const dates = useHomeRead("home-card-data", readCardData);
  if (!dates) return null;
  const rows = [
    { label: "Cards and prices", value: dates.cardsAndPrices },
    { label: "Banned list", value: dates.bannedList },
    { label: "Last backup", value: dates.lastBackup },
  ].filter((row) => row.value && formatShortDate(row.value));
  return (
    <section className="home-block home-card-data" aria-labelledby="home-card-data-title">
      <div className="home-block-head">
        <h2 id="home-card-data-title">Card data</h2>
      </div>
      <dl className="home-data-list">
        {rows.map((row) => (
          <DateRow key={row.label} label={row.label} value={row.value} />
        ))}
        <RuleBookRow effectiveDate={dates.ruleBookDate} />
      </dl>
      <button type="button" className="secondary-button home-update-button" onClick={openCardDataSettings}>
        Update cards
      </button>
    </section>
  );
}
