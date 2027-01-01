import { readApiJson } from "../api/client.js";
import { SetIcon } from "../cards/set-icon.js";
import { isSetMatch, openCardsSet, openCardsSets } from "../cards/cards-search-state.js";
import { formatShortDate } from "../shared/formatting.js";
import type { SetMatch } from "../shared/types.js";
import { useHomeRead } from "./use-home-read.js";

const MIN_SET_CARDS = 16;

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function tomorrowKey(now: Date): string {
  return dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
}

function readSetPage(raw: unknown): SetMatch[] {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { sets?: unknown }).sets)) {
    throw new Error("Set list response is invalid");
  }
  return (raw as { sets: unknown[] }).sets.filter(isSetMatch);
}

async function fetchSets(signal: AbortSignal, params: URLSearchParams): Promise<SetMatch[]> {
  return readSetPage(await readApiJson<unknown>(`/api/sets?${params}`, { signal }));
}

async function readSets(signal: AbortSignal): Promise<SetMatch[]> {
  const now = new Date();
  const today = dayKey(now);
  const upcomingParams = new URLSearchParams({
    offset: "0",
    limit: "2",
    sort: "release",
    direction: "asc",
    releasedFrom: tomorrowKey(now),
    minimumPrintingCount: String(MIN_SET_CARDS),
  });
  const releasedParams = new URLSearchParams({
    offset: "0",
    limit: "5",
    sort: "release",
    direction: "desc",
    releasedTo: today,
    minimumPrintingCount: String(MIN_SET_CARDS),
  });
  const [upcomingRows, releasedRows] = await Promise.all([
    fetchSets(signal, upcomingParams),
    fetchSets(signal, releasedParams),
  ]);
  const dated = (set: SetMatch) => set.releasedAt.state === "known" && Boolean(formatShortDate(set.releasedAt.value));
  const upcoming = upcomingRows
    .filter((set) => set.printingCount > 15 && dated(set) && (set.releasedAt as { value: string }).value > today)
    .sort((left, right) =>
      (left.releasedAt as { value: string }).value.localeCompare((right.releasedAt as { value: string }).value),
    )
    .slice(0, 2);
  const released = releasedRows
    .filter((set) => set.printingCount > 15 && dated(set) && (set.releasedAt as { value: string }).value <= today)
    .sort((left, right) =>
      (right.releasedAt as { value: string }).value.localeCompare((left.releasedAt as { value: string }).value),
    )
    .slice(0, upcoming.length > 0 ? 4 : 5);
  return [...upcoming, ...released];
}

/** Upcoming and newest released sets that open on Cards. */
export function SetsBlock() {
  const sets = useHomeRead("home-sets", readSets);
  if (!sets || sets.length === 0) return null;
  const today = dayKey(new Date());
  return (
    <section className="home-block home-sets" aria-labelledby="home-sets-title">
      <div className="home-block-head">
        <h2 id="home-sets-title">Sets</h2>
        <button type="button" className="home-link" onClick={openCardsSets}>
          All sets
        </button>
      </div>
      <ul className="home-row-list">
        {sets.map((set) => {
          const date = set.releasedAt.state === "known" ? set.releasedAt.value : "";
          const upcoming = date > today;
          return (
            <li key={set.setCode}>
              <button type="button" className="home-set-row" onClick={() => openCardsSet(set)}>
                <SetIcon setCode={set.setCode} rarity={set.rarity} />
                <span className="home-set-name">{set.setName}</span>
                <span className={upcoming ? "home-set-date home-set-date--upcoming" : "home-set-date"}>
                  {formatShortDate(date)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
