import type { DeckPrintingOption } from "@mtg-tool/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CardView } from "../cards/card-view.js";
import { AddToDeckAction } from "../decks/add-to-deck.js";
import { readTokenPrintings, tokenPrintingChoices } from "../decks/token-printing-picker.js";
import { cardHash } from "../navigation.js";
import { localImageSource } from "../image-source.js";
import { readPrintingLanguagePreference } from "../printing-language-preference.js";
import { MissingPicture } from "../shared/missing-picture.js";
import { type RecentCard, type RecentTokenRecord, RECENT_CARDS_LIMIT, loadRecentCards } from "./recent-cards.js";

const RECENT_GAP = 8;
const RECENT_MIN_WIDTH = 110;

function RecentCardTile({
  card,
  onOpen,
}: {
  card: RecentCard;
  onOpen: (card: RecentCard, opener: HTMLAnchorElement | HTMLButtonElement) => void;
}) {
  const [face, setFace] = useState<-1 | 0>(-1);
  const [failed, setFailed] = useState(false);
  const source = localImageSource(card.printingId, face, "normal");
  const content = failed ? (
    <span className="home-recent-missing">
      <MissingPicture reason="not-downloaded" />
    </span>
  ) : (
    <img
      src={source}
      alt={card.name}
      draggable={false}
      onError={() => {
        if (face === -1) setFace(0);
        else setFailed(true);
      }}
    />
  );
  if (!("oracleId" in card)) {
    return (
      <button
        type="button"
        className="home-recent-card"
        title={card.name}
        aria-label={card.name}
        onClick={(event) => {
          event.preventDefault();
          onOpen(card, event.currentTarget);
        }}
      >
        {content}
      </button>
    );
  }
  return (
    <a
      className="home-recent-card"
      href={cardHash(card.oracleId, card.printingId)}
      title={card.name}
      aria-label={card.name}
      onClick={(event) => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpen(card, event.currentTarget);
      }}
    >
      {content}
    </a>
  );
}

function RecentTokenView({
  card,
  onShowPrinting,
  onClose,
}: {
  card: RecentTokenRecord;
  onShowPrinting: (printingId: string) => void;
  onClose: () => void;
}) {
  const [initialPrintingId] = useState(card.printingId);
  const [options, setOptions] = useState<DeckPrintingOption[]>();
  useEffect(() => {
    const controller = new AbortController();
    readTokenPrintings(
      { name: card.name, ...(card.typeLine ? { typeLine: card.typeLine } : {}) },
      controller.signal,
    ).then(
      (loaded) => {
        if (controller.signal.aborted) return;
        setOptions(
          tokenPrintingChoices(
            loaded.filter(
              (option) =>
                option.lang === "en" || option.printingId === initialPrintingId || readPrintingLanguagePreference(),
            ),
          ),
        );
      },
      () => {
        if (!controller.signal.aborted) setOptions([]);
      },
    );
    return () => controller.abort();
  }, [card.name, card.typeLine, initialPrintingId]);
  return (
    <CardView
      printingId={card.printingId}
      row={{
        printingId: card.printingId,
        printingSaved: true,
        token: { name: card.name, typeLine: card.typeLine, options },
      }}
      onShowPrinting={(_oracleId, printingId) => onShowPrinting(printingId)}
      onClose={onClose}
      actions={() => null}
    />
  );
}

/** The last viewed card pictures, in one row of only the cards that fit. */
export function RecentCardsBlock({ writeToken }: { writeToken: string }) {
  const [viewCard, setViewCard] = useState<RecentCard | null>(null);
  const opener = useRef<HTMLAnchorElement | HTMLButtonElement | null>(null);
  useEffect(() => {
    const onPopState = () => setViewCard(null);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  useEffect(() => {
    if (!viewCard && opener.current) {
      opener.current.focus({ preventScroll: true });
      opener.current = null;
    }
  }, [viewCard]);
  const [cards] = useState(loadRecentCards);
  const row = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(RECENT_CARDS_LIMIT);

  useLayoutEffect(() => {
    if (cards.length === 0) return;
    const element = row.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      if (!(width > 0)) {
        setFit(RECENT_CARDS_LIMIT);
        return;
      }
      setFit(
        Math.max(1, Math.min(RECENT_CARDS_LIMIT, Math.floor((width + RECENT_GAP) / (RECENT_MIN_WIDTH + RECENT_GAP)))),
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [cards.length]);

  if (cards.length === 0) return null;
  const shown = cards.slice(0, Math.min(fit, cards.length));
  return (
    <section className="home-block home-recent" aria-labelledby="home-recent-title">
      <h2 id="home-recent-title">Recently viewed</h2>
      <div ref={row} className="home-recent-row" style={{ gridTemplateColumns: `repeat(${fit}, minmax(0, 1fr))` }}>
        {shown.map((card) => (
          <RecentCardTile
            key={card.printingId}
            card={card}
            onOpen={(selected, element) => {
              opener.current = element;
              window.history.pushState({ ...window.history.state, homeCard: true }, "", window.location.href);
              setViewCard(selected);
            }}
          />
        ))}
      </div>
      {viewCard &&
        ("oracleId" in viewCard ? (
          <CardView
            key={viewCard.oracleId}
            oracleId={viewCard.oracleId}
            printingId={viewCard.printingId}
            onShowPrinting={(oracleId, printingId) =>
              setViewCard((current) =>
                current && "oracleId" in current
                  ? { ...current, oracleId: oracleId || current.oracleId, printingId }
                  : current,
              )
            }
            onClose={() => window.history.back()}
            actions={({ refusal, ...card }) => (
              <AddToDeckAction key={card.oracleId} card={card} writeToken={writeToken} refusal={refusal} />
            )}
          />
        ) : (
          <RecentTokenView
            key={`token:${viewCard.name}:${viewCard.typeLine ?? ""}`}
            card={viewCard}
            onShowPrinting={(printingId) =>
              setViewCard((current) => (current && !("oracleId" in current) ? { ...current, printingId } : current))
            }
            onClose={() => window.history.back()}
          />
        ))}
    </section>
  );
}
