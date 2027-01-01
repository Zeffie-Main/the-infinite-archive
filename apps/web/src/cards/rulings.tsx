import { type CardRulingsResponse, cardRulingsResponseSchema } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { SymbolText } from "../mana-symbols.js";

type ReadyRulings = Extract<CardRulingsResponse, { state: "ready" }>;
type LoadedRulings =
  | { oracleId: string; state: "ready"; data: ReadyRulings }
  | { oracleId: string; state: "not-downloaded" }
  | { oracleId: string; state: "failed" };

/** One line per paragraph; reminder text in parentheses is set in italics. */
export function RulesText({ text }: { text: string }) {
  return text.split("\n").map((line, index) => (
    <p key={index}>
      {line.split(/(\([^()]*\))/).map((part, position) =>
        position % 2 ? (
          <i key={position}>
            <SymbolText text={part} />
          </i>
        ) : (
          <SymbolText key={position} text={part} />
        ),
      )}
    </p>
  ));
}

/** Flavor text marks stressed words as *word*. */
export function FlavorText({ text }: { text: string }) {
  return text.split(/\*(?=\S)([^*]+)\*/).map((part, index) => (index % 2 ? <em key={index}>{part}</em> : part));
}

/** Formats a plain calendar date without letting local midnight shift its day. */
function plainDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(value);
  if (!match) return value;
  const date = new Date(Date.UTC(Number(match[1]!), Number(match[2]!) - 1, Number(match[3]!)));
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

/** Card rulings read once when the card opens, in a closed section until the user opens it. */
export function CardRulings({ oracleId }: { oracleId: string }) {
  const [loaded, setLoaded] = useState<LoadedRulings | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    readApiJson<unknown>(`/api/cards/${encodeURIComponent(oracleId)}/rulings`, { signal: controller.signal })
      .then((body) => parseWire(cardRulingsResponseSchema, body))
      .then((response) => {
        if (!active) return;
        setLoaded(
          response.state === "ready"
            ? { oracleId, state: "ready", data: response }
            : { oracleId, state: "not-downloaded" },
        );
      })
      .catch(() => {
        if (active) setLoaded({ oracleId, state: "failed" });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [oracleId]);

  const current = loaded?.oracleId === oracleId ? loaded : null;
  if (!current) return <div className="card-rulings card-rulings--loading" aria-hidden="true" />;
  if (current.state === "failed") {
    return <p className="card-rulings card-rulings--message">Rulings could not be read.</p>;
  }
  if (current.state === "not-downloaded") {
    return (
      <p className="card-rulings card-rulings--message">Rulings not downloaded. They come with the next card update.</p>
    );
  }
  if (current.data.rulings.length === 0) {
    return <p className="card-rulings card-rulings--message">No rulings for this card.</p>;
  }
  const { rulings, updatedAt } = current.data;
  return (
    <details className="card-rulings" key={oracleId}>
      <summary>
        <span>
          <b>Rulings</b> {rulings.length.toLocaleString()}
        </span>
      </summary>
      <ul className="card-rulings-list">
        {rulings.map((ruling, index) => (
          <li key={index} className="card-rulings-item">
            <p className="card-rulings-meta">
              <time dateTime={ruling.publishedAt}>{plainDate(ruling.publishedAt)}</time>
              {ruling.source === "scryfall" && <span>Scryfall note</span>}
            </p>
            <div className="card-rulings-text">
              <RulesText text={ruling.comment} />
            </div>
          </li>
        ))}
      </ul>
      <p className="card-rulings-aside">Rulings from Scryfall, as of {plainDate(updatedAt)}.</p>
    </details>
  );
}
