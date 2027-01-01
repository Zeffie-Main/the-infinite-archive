import {
  type DeckDocument,
  type DeckPlanCard,
  type DeckPlanGroup,
  type DeckPlanResponse,
  deckPlanResponseSchema,
} from "@mtg-tool/shared";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson } from "../api/client.js";
import { CopyCardListButton } from "../shared/copy-card-list.js";
import { formatLocalDate, formatMoney } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import "./plan-decks.css";

// The plan route takes at most this many decks (deckPlanRequestSchema).
const maxDecks = 100;

export type PlanDecksDialogDeck = {
  deckId: DeckDocument["deckId"];
  title: string;
  registered: boolean;
};

type PlanState =
  | { key: string; status: "loading" }
  | { key: string; status: "ready"; plan: DeckPlanResponse }
  | { key: string; status: "error"; message: string };

function plural(count: number, singular: string, pluralForm: string) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function resultLine(plan: DeckPlanResponse, share: boolean): string | null {
  const { shared, other } = plan;
  if (shared.cards.length === 0)
    return other.cards.length === 0 ? "You have enough copies for all of these decks." : null;
  let line = share
    ? `You are short of ${plural(shared.cards.length, "card", "cards")} that more than one deck wants.`
    : `${plural(shared.cards.length, "card is", "cards are")} wanted by more decks than you have copies for.`;
  if (shared.cost !== null) {
    line += ` ${plural(shared.missingCopies, "more copy", "more copies")} would cost ${
      shared.unpricedCards > 0 ? "at least " : "about "
    }${formatMoney(shared.cost, "USD")}`;
    line +=
      shared.unpricedCards > 0 ? `, ${plural(shared.unpricedCards, "card has no price", "cards have no price")}.` : ".";
  } else {
    line += ` ${plural(shared.missingCopies, "more copy", "more copies")}. No prices yet.`;
  }
  return line;
}

function otherSummary(group: DeckPlanGroup): string {
  const heading = `${plural(group.cards.length, "other card", "other cards")} you still need`;
  if (group.cost === null) return `${heading}, no prices yet`;
  if (group.unpricedCards > 0)
    return `${heading}, at least ${formatMoney(group.cost, "USD")}, ${plural(group.unpricedCards, "card has no price", "cards have no price")}`;
  return `${heading}, about ${formatMoney(group.cost, "USD")}`;
}

type CardDeck = DeckPlanCard["decks"][number];

function deckList(decks: readonly CardDeck[], count: (deck: CardDeck) => number) {
  return decks
    .map((deck) => {
      const amount = count(deck);
      return `${deck.title}${amount > 1 ? ` ×${amount}` : ""}`;
    })
    .join("; "); // Deck names often hold a comma ("Krenko, Mob Boss").
}

function PlanCardRow({ card, share }: { card: DeckPlanCard; share: boolean }) {
  let deckSummary: string;
  if (share) {
    deckSummary = `Wanted by ${deckList(card.decks, (deck) => deck.quantity)}`;
  } else {
    const goes = card.decks.filter((deck) => deck.gets > 0);
    const misses = card.decks.filter((deck) => deck.gets < deck.quantity);
    const halves: string[] = [];
    if (goes.length > 0) halves.push(`Goes to ${deckList(goes, (deck) => deck.gets)}`);
    if (misses.length > 0) halves.push(`Missing in ${deckList(misses, (deck) => deck.quantity - deck.gets)}`);
    deckSummary = halves.join(" · ");
  }
  return (
    <li className="plan-decks-row">
      <div className="plan-decks-card">
        <span className="plan-decks-name">{card.name}</span>
        <span className="plan-decks-decks">{deckSummary}</span>
      </div>
      <div className="plan-decks-side">
        <span className="plan-decks-have">{`Have ${card.have}, need ${card.need}`}</span>
        <span className="plan-decks-price">{card.cost === null ? "No price" : formatMoney(card.cost, "USD")}</span>
      </div>
    </li>
  );
}

function PlanResults({ plan, share }: { plan: DeckPlanResponse; share: boolean }) {
  const summary = resultLine(plan, share);
  const unmatched = [
    ...(plan.unmatchedDeckEntries > 0
      ? [`${plural(plan.unmatchedDeckEntries, "deck entry", "deck entries")} could not be matched to a card.`]
      : []),
    ...(plan.unmatchedLotCopies > 0
      ? [`${plural(plan.unmatchedLotCopies, "copy", "copies")} in your binders could not be matched to a card.`]
      : []),
  ];
  return (
    <div className="plan-decks-results">
      {summary && (
        <p className="plan-decks-result" role="status">
          {summary}
        </p>
      )}
      {plan.shared.cards.length > 0 && (
        <ul className="plan-decks-list">
          {plan.shared.cards.map((card) => (
            <PlanCardRow key={card.oracleId} card={card} share={share} />
          ))}
        </ul>
      )}
      {plan.other.cards.length > 0 && (
        <details className="plan-decks-other">
          <summary>{otherSummary(plan.other)}</summary>
          <ul className="plan-decks-list">
            {plan.other.cards.map((card) => (
              <PlanCardRow key={card.oracleId} card={card} share={share} />
            ))}
          </ul>
        </details>
      )}
      {plan.basicLandsSkipped > 0 && (
        <p className="plan-decks-note">{`Basic lands not counted: ${plan.basicLandsSkipped}`}</p>
      )}
      {plan.pricesFrom !== null && (
        <p className="plan-decks-note">{`Prices from ${formatLocalDate(plan.pricesFrom)}`}</p>
      )}
      {unmatched.map((line) => (
        <p key={line} className="plan-decks-note">
          {line}
        </p>
      ))}
    </div>
  );
}

type MoveDirection = "up" | "down";
type PlanDeckId = PlanDecksDialogDeck["deckId"];

export function PlanDecksDialog({ decks, onClose }: { decks: readonly PlanDecksDialogDeck[]; onClose: () => void }) {
  const eligible = useMemo(() => decks.filter((deck) => !deck.registered), [decks]);
  const hasRegistered = useMemo(() => decks.some((deck) => deck.registered), [decks]);
  const deckById = useMemo(() => new Map(eligible.map((deck) => [deck.deckId, deck])), [eligible]);
  const [order, setOrder] = useState(() => eligible.map((deck) => deck.deckId));
  const [selected, setSelected] = useState(() => new Set(eligible.map((deck) => deck.deckId)));
  const [share, setShare] = useState(false);
  const [deletedNotes, setDeletedNotes] = useState<string[]>([]);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<PlanState>();
  const shareHelpId = useId();
  const orderedDecks = useMemo(
    () =>
      order.flatMap((deckId) => {
        const deck = deckById.get(deckId);
        return deck ? [deck] : [];
      }),
    [deckById, order],
  );
  const selectedIds = useMemo(
    () => orderedDecks.filter((deck) => selected.has(deck.deckId)).map((deck) => deck.deckId),
    [orderedDecks, selected],
  );
  const selectedKey = selectedIds.join(",");
  const key = `${selectedKey}:${share ? "1" : "0"}:${retry}`;
  const keyRef = useRef(key);
  keyRef.current = key;
  // Read through a ref: a deck list that only changed identity must not load the plan again.
  const deckByIdRef = useRef(deckById);
  deckByIdRef.current = deckById;
  const moveButtons = useRef(new Map<PlanDeckId, Partial<Record<MoveDirection, HTMLButtonElement | null>>>());
  const pendingFocus = useRef<{ deckId: PlanDeckId; direction: MoveDirection } | null>(null);

  const moveDeck = (deckId: PlanDeckId, direction: MoveDirection) => {
    // Unticked decks take no copies, so a move passes them.
    const neighbour = selectedIds[selectedIds.indexOf(deckId) + (direction === "up" ? -1 : 1)];
    if (!neighbour) return;
    pendingFocus.current = { deckId, direction };
    setOrder((current) => current.map((id) => (id === deckId ? neighbour : id === neighbour ? deckId : id)));
  };

  const moveButtonRef = (deckId: PlanDeckId, direction: MoveDirection) => (element: HTMLButtonElement | null) => {
    const buttons = moveButtons.current.get(deckId) ?? {};
    buttons[direction] = element;
    if (buttons.up || buttons.down) moveButtons.current.set(deckId, buttons);
    else moveButtons.current.delete(deckId);
  };

  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    pendingFocus.current = null;
    const buttons = moveButtons.current.get(pending.deckId);
    if (!buttons) return;
    const primary = directionButtons(buttons, pending.direction);
    const fallback = directionButtons(buttons, pending.direction === "up" ? "down" : "up");
    const target = primary && !primary.disabled ? primary : fallback && !fallback.disabled ? fallback : null;
    target?.focus();
  }, [order, share]);

  useEffect(() => {
    if (!selectedKey) return;
    const ids = selectedKey.split(",");
    if (ids.length < 2 || ids.length > maxDecks) return;
    const controller = new AbortController();
    setState({ key, status: "loading" });
    const query = `${ids.map((deckId) => `deckId=${encodeURIComponent(deckId)}`).join("&")}${share ? "&share=1" : ""}`;
    void (async () => {
      try {
        const plan = parseWire(
          deckPlanResponseSchema,
          await readApiJson<unknown>(`/api/decks/plan?${query}`, { signal: controller.signal }),
        );
        if (controller.signal.aborted || keyRef.current !== key) return;
        setState({ key, status: "ready", plan });
      } catch (error) {
        if (controller.signal.aborted || keyRef.current !== key) return;
        const deletedId =
          error instanceof ApiError && error.status === 404 && error.message === "Deck not found"
            ? error.deckId
            : undefined;
        const deletedDeck = deletedId ? deckByIdRef.current.get(deletedId as PlanDeckId) : undefined;
        if (deletedDeck) {
          const message = `${deletedDeck.title} was deleted and is left out.`;
          setOrder((existing) => existing.filter((id) => id !== deletedDeck.deckId));
          setSelected((existing) => {
            if (!existing.has(deletedDeck.deckId)) return existing;
            const next = new Set(existing);
            next.delete(deletedDeck.deckId);
            return next;
          });
          setDeletedNotes((existing) => (existing.includes(message) ? existing : [...existing, message]));
          return;
        }
        setState({
          key,
          status: "error",
          message: error instanceof Error ? error.message : "The deck plan could not be loaded.",
        });
      }
    })();
    return () => controller.abort();
  }, [key, selectedKey, share]);

  const current = state?.key === key ? state : undefined;
  const copyLines =
    current?.status === "ready"
      ? [...current.plan.shared.cards, ...current.plan.other.cards].map((card) => ({
          name: card.name,
          quantity: card.missing,
        }))
      : [];
  return (
    <SheetDialog title="Plan decks together" onClose={onClose} className="sheet--wide plan-decks-dialog">
      <h3 className="plan-decks-heading">Decks to plan</h3>
      {!share && <p className="plan-decks-hint">Copies go to the decks from top to bottom.</p>}
      <div className="plan-decks-choices" role="group" aria-label="Decks to plan">
        {orderedDecks.map((deck) => (
          <div key={deck.deckId} className="plan-decks-choice-row">
            <label className="plan-decks-choice">
              <input
                type="checkbox"
                checked={selected.has(deck.deckId)}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setSelected((existing) => {
                    const next = new Set(existing);
                    if (checked) next.add(deck.deckId);
                    else next.delete(deck.deckId);
                    return next;
                  });
                }}
              />
              <span>{deck.title}</span>
            </label>
            {!share && selected.has(deck.deckId) && (
              <div className="plan-decks-move">
                <button
                  type="button"
                  className="secondary-button plan-decks-move-button plan-decks-move-button--up"
                  aria-label={`Move ${deck.title} up`}
                  title={`Move ${deck.title} up`}
                  disabled={deck.deckId === selectedIds[0]}
                  ref={moveButtonRef(deck.deckId, "up")}
                  onClick={() => moveDeck(deck.deckId, "up")}
                >
                  <Icon name="back" className="back-arrow-icon" />
                </button>
                <button
                  type="button"
                  className="secondary-button plan-decks-move-button plan-decks-move-button--down"
                  aria-label={`Move ${deck.title} down`}
                  title={`Move ${deck.title} down`}
                  disabled={deck.deckId === selectedIds.at(-1)}
                  ref={moveButtonRef(deck.deckId, "down")}
                  onClick={() => moveDeck(deck.deckId, "down")}
                >
                  <Icon name="back" className="back-arrow-icon" />
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
      <label className="plan-decks-choice plan-decks-share">
        <input
          type="checkbox"
          checked={share}
          aria-describedby={shareHelpId}
          onChange={(event) => setShare(event.currentTarget.checked)}
        />
        <span>Share copies between decks</span>
      </label>
      <p className="plan-decks-hint" id={shareHelpId}>
        One copy counts for every deck, if you move cards between them.
      </p>
      {deletedNotes.map((note) => (
        <p key={note} className="plan-decks-hint" role="status">
          {note}
        </p>
      ))}
      {hasRegistered && <p className="plan-decks-note">Registered decks keep their own copies and are not counted.</p>}
      {selectedIds.length < 2 ? (
        <p className="sheet-body">Choose at least two decks.</p>
      ) : selectedIds.length > maxDecks ? (
        <p className="sheet-body">Choose at most {maxDecks} decks.</p>
      ) : !current || current.status === "loading" ? (
        <p className="sheet-body" role="status">
          Loading deck plan…
        </p>
      ) : current.status === "error" ? (
        <div className="plan-decks-error" role="alert">
          <p>{current.message}</p>
          <button type="button" className="secondary-button" onClick={() => setRetry((value) => value + 1)}>
            Try again
          </button>
        </div>
      ) : (
        <PlanResults plan={current.plan} share={share} />
      )}
      <SheetActions>
        {copyLines.length > 0 ? <CopyCardListButton lines={copyLines} label="Copy list" /> : <span />}
        <button type="button" className="secondary-button" onClick={onClose}>
          Close
        </button>
      </SheetActions>
    </SheetDialog>
  );
}

function directionButtons(buttons: Partial<Record<MoveDirection, HTMLButtonElement | null>>, direction: MoveDirection) {
  return direction === "up" ? buttons.up : buttons.down;
}
