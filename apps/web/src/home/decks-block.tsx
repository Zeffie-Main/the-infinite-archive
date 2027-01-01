import { type DeckSummary, deckListResponseSchema } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { DeckArtwork } from "../decks/deck-tile.js";
import { deckHash } from "../navigation.js";
import { formatShortDate } from "../shared/formatting.js";
import { useHomeRead } from "./use-home-read.js";

async function readDecks(signal: AbortSignal): Promise<DeckSummary[]> {
  const body = parseWire(deckListResponseSchema, await readApiJson<unknown>("/api/decks", { signal }));
  return [...body.decks].sort(
    (left, right) =>
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
      left.title.localeCompare(right.title, "en-US") ||
      left.deckId.localeCompare(right.deckId),
  );
}

function deckCardCount(deck: DeckSummary): string {
  const count = deck.playableQuantity ?? deck.entryCount;
  return `${count.toLocaleString("en-US")} ${count === 1 ? "card" : "cards"}`;
}

/** The four most recently edited decks. */
export function DecksBlock() {
  const decks = useHomeRead("home-decks", readDecks);
  if (!decks) return null;
  const shown = decks.slice(0, 4);

  return (
    <section className="home-block home-decks" aria-labelledby="home-decks-title">
      <div className="home-block-head">
        <h2 id="home-decks-title">Decks</h2>
        <a className="home-link" href="#decks">
          All decks
        </a>
      </div>
      {decks.length === 0 ? (
        <div className="home-decks-empty">
          <span>No decks yet.</span>
          <a className="secondary-button" href="#decks">
            Make or import a deck
          </a>
        </div>
      ) : (
        <ul className="home-deck-grid">
          {shown.map((deck) => (
            <li key={deck.deckId}>
              <a className="home-deck" href={deckHash(deck.deckId)} title={deck.title}>
                <span className="home-deck-art">
                  <DeckArtwork deck={deck} />
                </span>
                <strong className="home-deck-title">{deck.title}</strong>
                <span className="home-deck-meta">
                  <span>{deckCardCount(deck)}</span>
                  <span>{formatShortDate(deck.updatedAt)}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
