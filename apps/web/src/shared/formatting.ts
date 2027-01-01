import type { Finish } from "../printing-groups.js";

export function faceLabel(faceIndex: number) {
  if (faceIndex < 0) return "Full card";
  if (faceIndex === 0) return "Front face";
  if (faceIndex === 1) return "Back face";
  return `Face ${faceIndex + 1}`;
}

export function finishLabel(finish: Finish | null) {
  if (finish === "nonfoil") return "Regular";
  if (finish === "foil") return "Foil";
  if (finish === "etched") return "Etched";
  return "Finish unknown";
}

export function finishEffectClass(finish: Finish | null) {
  if (finish === "foil") return "finish-effect finish-effect--foil";
  if (finish === "etched") return "finish-effect finish-effect--etched";
  return "finish-effect";
}

export function formatMoney(amount: string, currency: string) {
  const numeric = Number(amount);
  if (!Number.isFinite(numeric)) return `${amount} ${currency}`;
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(numeric);
}

export function formatProvider(value: string) {
  const known: Record<string, string> = { scryfall: "Scryfall", tcgplayer: "TCGplayer", cardkingdom: "Card Kingdom" };
  return known[value.toLowerCase()] ?? value;
}

export function languageName(code: string) {
  const names: Record<string, string> = {
    en: "English",
    ja: "Japanese",
    de: "German",
    fr: "French",
    it: "Italian",
    es: "Spanish",
    pt: "Portuguese",
    ko: "Korean",
    ru: "Russian",
    zhs: "Simplified Chinese",
    zht: "Traditional Chinese",
  };
  return names[code] ?? code.toUpperCase();
}

export function formatDate(value: string) {
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" }).format(date);
}

/** `June 17, 2011` with a two-digit day; the calendar date is read from the string, never through a time zone. */
export function formatLongDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const month = new Date(Date.UTC(2000, Number(match[2]) - 1, 1)).toLocaleString("en-US", {
    month: "long",
    timeZone: "UTC",
  });
  return `${month} ${match[3]}, ${match[1]}`;
}

/** `November 6, 2026` with no leading zero; the calendar date is read from the string, never through a time zone. */
export function formatRuleBookDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const month = new Date(Date.UTC(2000, Number(match[2]) - 1, 1)).toLocaleString("en-US", {
    month: "long",
    timeZone: "UTC",
  });
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

export function formatDateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "date unavailable"
    : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function calendarDay(value: string | Date): { year: number; month: number; day: number } | null {
  if (typeof value === "string") {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (dateOnly) {
      const year = Number(dateOnly[1]);
      const month = Number(dateOnly[2]);
      const day = Number(dateOnly[3]);
      const check = new Date(Date.UTC(year, month - 1, day));
      if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day)
        return null;
      return { year, month, day };
    }
  }
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return null;
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
}

/** A short calendar day: Today, Yesterday, or "Dec 26" with the year only when it is not this year. */
export function formatShortDate(value: string | Date, now: Date = new Date()): string {
  const day = calendarDay(value);
  const today = calendarDay(now);
  if (!day || !today) return "";
  const days = Math.round(
    (Date.UTC(today.year, today.month - 1, today.day) - Date.UTC(day.year, day.month - 1, day.day)) / 86_400_000,
  );
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const month = new Date(Date.UTC(2000, day.month - 1, 1)).toLocaleString("en-US", {
    month: "short",
    timeZone: "UTC",
  });
  const date = `${month} ${day.day}`;
  return day.year === today.year ? date : `${date}, ${day.year}`;
}

/** The same short day after a word: "since yesterday", "since Dec 26". */
export function formatShortDateInText(value: string | Date): string {
  return formatShortDate(value).replace(/^(?:Today|Yesterday)$/, (word) => word.toLowerCase());
}

/** The local calendar day of a timestamp, in the same medium style as `formatDateTime`'s date part. */
export function formatLocalDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "date unavailable"
    : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

export function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes.toLocaleString()} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

export function formatCondition(value: string) {
  const labels: Record<string, string> = {
    mint: "Mint",
    near_mint: "Near mint",
    excellent: "Excellent",
    good: "Good",
    lightly_played: "Lightly played",
    played: "Played",
    poor: "Poor",
    moderately_played: "Moderately played",
    heavily_played: "Heavily played",
    damaged: "Damaged",
    unknown: "Condition unknown",
  };
  return labels[value] ?? value.replaceAll("_", " ");
}
