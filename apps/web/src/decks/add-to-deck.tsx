import {
  DECK_TITLE_MAX_LENGTH,
  type DeckBoard,
  type DeckDocument,
  type DeckEntry,
  deckDocumentResponseSchema,
  deckEntrySchema,
  deckListResponseSchema,
  type Finish,
  paperRefusal,
} from "@mtg-tool/shared";
import {
  type CSSProperties,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { requireBrowserResult } from "../cards/printing-wire.js";
import { ContextMenu } from "../shared/context-menu.js";
import { placeViewportPanel } from "../shared/floating-panel-placement.js";
import { Icon } from "../shared/icons.js";
import { AddToWishlistStep } from "../wishlist/add-to-wishlist.js";

export type AddToDeckCard = {
  cardName: string;
  oracleId?: string;
  printingId?: string;
  finish?: Finish | null;
  /** The tile stands for the whole card, so any printing is saved, not the pictured one. */
  anyPrinting?: boolean;
};

/** Lets a tile or an existing card menu open this panel through its own trigger. */
export type AddToDeckActionHandle = {
  openAt: (x: number, y: number) => void;
  openWishlistAt: (x: number, y: number, returnFocus?: HTMLElement | null) => void;
};

export function buildAddToDeckEntry(card: AddToDeckCard, board: DeckBoard, quantity: number): DeckEntry {
  if (!card.oracleId) throw new Error("Oracle identity is unavailable for this card.");
  if (!validAddQuantity(quantity)) throw new Error("Quantity must be between 1 and 10,000.");
  return deckEntrySchema.parse({
    entryId: crypto.randomUUID(),
    board,
    quantity,
    name: card.cardName,
    identity: { state: "known", oracleId: card.oracleId },
    printing:
      card.printingId && !card.anyPrinting
        ? {
            state: "printing",
            printingId: card.printingId,
            finish: card.finish ? { state: "exact", value: card.finish } : { state: "any" },
          }
        : { state: "unlocked" },
  });
}

export function appendAddToDeckEntry(document: DeckDocument, entry: DeckEntry): DeckDocument {
  return { ...document, version: { ...document.version, entries: [...document.version.entries, entry] } };
}

export function validAddQuantity(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity >= 1 && quantity <= 10_000;
}

export const addToDeckBoards = [
  ["mainboard", "Mainboard"],
  ["sideboard", "Sideboard"],
  ["maybeboard", "Maybeboard"],
] as const satisfies ReadonlyArray<readonly [DeckBoard, string]>;

const addToDeckOpenEvent = "mtg:add-to-deck-open";

type UnconfirmedAdd = {
  entry: DeckEntry;
  expectedHead?: DeckDocument["version"]["versionId"];
  retryReady: boolean;
};

// Retain an unconfirmed write across menu dismissal and route changes in this window.
const cardWrites = new Map<string, UnconfirmedAdd | null>();

const readDeckDirectory = async () => parseWire(deckListResponseSchema, await readApiJson("/api/decks"));
const readDeck = async (deckId: string) =>
  parseWire(deckDocumentResponseSchema, await readApiJson(`/api/decks/${encodeURIComponent(deckId)}`));

async function findCreatedDeck(
  directory: Awaited<ReturnType<typeof readDeckDirectory>>,
  title: string,
  entry: DeckEntry,
) {
  for (const candidate of directory.decks.filter((deck) => deck.title === title)) {
    const { document } = await readDeck(candidate.deckId);
    if (hasAddedEntry(document, entry)) return document;
  }
}

const hasAddedEntry = (document: DeckDocument, entry: DeckEntry) =>
  document.version.entries.some((saved) => saved.entryId === entry.entryId);

const unconfirmedMessage = "The save could not be confirmed. Check the saved result before trying again.";
const retryMessage = "The save could not be confirmed. Select Retry add to try the same add again.";

export { placeFloatingPanel as placeAddToDeckPanel } from "../shared/floating-panel-placement.js";

export function AddToDeckAction({
  card,
  writeToken,
  compact = false,
  menuOnly = false,
  hideWishlist = false,
  refusal,
  onAddToBinder,
  ref,
}: {
  card: AddToDeckCard;
  writeToken: string;
  compact?: boolean;
  /** Mounts the panel for an existing card menu, without a visible trigger of its own. */
  menuOnly?: boolean;
  /** The surface offers wishlist from its own card menu instead. */
  hideWishlist?: boolean;
  /** Why this card can't go in a paper deck or wishlist; shown as the menu's one, disabled item. */
  refusal?: string;
  /** Shows the sibling Add to binder button when supplied. */
  onAddToBinder?: () => void;
  ref?: Ref<AddToDeckActionHandle>;
}) {
  const actionId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const wishlistTrigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const refusalId = useId();
  const [open, setOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null);
  const [menuTriggerRect, setMenuTriggerRect] = useState<DOMRect | null>(null);
  const [panelPosition, setPanelPosition] = useState<CSSProperties>();
  const [mode, setMode] = useState<"menu" | "new" | "existing" | "wishlist">("menu");
  const [title, setTitle] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [board, setBoard] = useState<DeckBoard>("mainboard");
  const [deckId, setDeckId] = useState("");
  const [decks, setDecks] = useState<Array<{ deckId: string; title: string }>>([]);
  const [directoryError, setDirectoryError] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedIntent, setSavedIntent] = useState("");
  const [message, setMessage] = useState("");
  const intent = JSON.stringify([
    card.printingId ?? card.oracleId ?? card.cardName,
    card.finish,
    mode,
    mode === "new" ? title.trim() : deckId,
    mode === "new" ? "mainboard" : board,
    Number(quantity),
  ]);
  const pending = cardWrites.get(intent);
  const saved = savedIntent === intent;
  const formGeneration = useRef(0);
  const busy = useRef(false);

  useLayoutEffect(() => {
    setSavedIntent("");
    setMessage("");
    return () => {
      formGeneration.current += 1;
    };
  }, [intent, open]);

  useEffect(() => {
    const closeWhenAnotherMenuOpens = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== actionId) setOpen(false);
    };
    document.addEventListener(addToDeckOpenEvent, closeWhenAnotherMenuOpens);
    return () => document.removeEventListener(addToDeckOpenEvent, closeWhenAnotherMenuOpens);
  }, [actionId]);

  useEffect(() => {
    if (!open || mode === "menu") return;
    const closeWhenClickingOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (panel.current?.contains(event.target) || trigger.current?.contains(event.target)) return;
      setOpen(false);
    };
    // Focus can stay on the trigger (outside the portaled panel) right after opening, so Escape is also heard on the document.
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setOpen(false);
      (returnFocus.current?.isConnected ? returnFocus.current : trigger.current)?.focus();
    };
    document.addEventListener("pointerdown", closeWhenClickingOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeWhenClickingOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open, mode]);

  useEffect(() => {
    if (!open || mode !== "existing") return;
    const controller = new AbortController();
    setLoading(true);
    setDirectoryError("");
    readApiJson<unknown>("/api/decks", { signal: controller.signal })
      .then((value) =>
        parseWire(deckListResponseSchema, value).decks.map((deck) => ({ deckId: deck.deckId, title: deck.title })),
      )
      .then((items) => {
        if (controller.signal.aborted) return;
        setDecks(items);
        setDeckId((current) => {
          if (!current) return items[0]?.deckId ?? "";
          return items.some((item) => item.deckId === current) ? current : "";
        });
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setDecks([]);
          setDeckId("");
          setDirectoryError((error as Error).message);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, mode]);

  useLayoutEffect(() => {
    if (!open || mode === "menu") return;
    const anchorElement = () => {
      const kept = returnFocus.current;
      return kept?.isConnected ? kept : trigger.current;
    };
    const positionPanel = () => {
      if (!panel.current) return;
      const anchor = anchorElement();
      if (!anchor) return;
      const panelRect = panel.current.getBoundingClientRect();
      setPanelPosition(
        placeViewportPanel(
          panel.current,
          menuAnchor
            ? // The pointer becomes the anchor: left edge at the click, opening below it.
              { top: menuAnchor.y, right: menuAnchor.x + panelRect.width, bottom: menuAnchor.y }
            : anchor.getBoundingClientRect(),
          panelRect,
        ),
      );
    };
    positionPanel();
    const resizeObserver = new ResizeObserver(positionPanel);
    if (panel.current) resizeObserver.observe(panel.current);
    resizeObserver.observe(document.documentElement);
    const visualViewport = window.visualViewport;
    const closeOrRepositionOnScroll = (event: Event) => {
      // Tabbing through the panel's own overflow scroller must not close it and discard a typed name.
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      // A pointer-opened menu follows the click, not the tile, so scrolling dismisses it.
      if (menuAnchor) {
        setOpen(false);
        return;
      }
      const triggerRect = anchorElement()?.getBoundingClientRect();
      if (
        triggerRect &&
        (triggerRect.bottom <= 0 ||
          triggerRect.top >= window.innerHeight ||
          triggerRect.right <= 0 ||
          triggerRect.left >= window.innerWidth)
      ) {
        setOpen(false);
        return;
      }
      positionPanel();
    };
    window.addEventListener("resize", positionPanel);
    window.addEventListener("scroll", closeOrRepositionOnScroll, true);
    visualViewport?.addEventListener("resize", positionPanel);
    visualViewport?.addEventListener("scroll", closeOrRepositionOnScroll);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", positionPanel);
      window.removeEventListener("scroll", closeOrRepositionOnScroll, true);
      visualViewport?.removeEventListener("resize", positionPanel);
      visualViewport?.removeEventListener("scroll", closeOrRepositionOnScroll);
    };
  }, [open, menuAnchor, mode]);

  const cardOracleId = card.oracleId;
  const cardPrintingId = card.printingId;
  const resolveOracleId = useCallback(async () => {
    if (cardOracleId) return cardOracleId;
    if (!cardPrintingId) throw new Error("Oracle identity is unavailable for this card.");
    const result = requireBrowserResult(
      await readApiJson<unknown>(
        `/api/cards/printings?printingId=${encodeURIComponent(cardPrintingId)}&scope=printing&currency=USD`,
      ),
    );
    const printing = result.variants.find((variant) => variant.printingId === cardPrintingId);
    const paperOnly = paperRefusal(result.card) ?? paperRefusal(printing ?? {}, "printing");
    if (paperOnly) throw new Error(paperOnly);
    if (!result.card.oracleId) throw new Error("Oracle identity is unavailable for this exact printing.");
    return result.card.oracleId;
  }, [cardOracleId, cardPrintingId]);

  const submit = async () => {
    if (busy.current || saved || (mode === "existing" && loading)) return;
    let attempt = cardWrites.get(intent);
    if (attempt === null) {
      setMessage("This add is already in progress.");
      return;
    }
    const recovering = attempt !== undefined;
    if (pending && pending.entry.entryId !== attempt?.entry.entryId) {
      setMessage("This add was checked in another menu. Review the current action.");
      return;
    }
    const checking = recovering && (!pending?.retryReady || !attempt?.retryReady);
    const generation = formGeneration.current;
    const currentForm = () => generation === formGeneration.current;
    const report = (value: string) => {
      if (currentForm()) setMessage(value);
    };
    const confirm = (value: string) => {
      if (!currentForm()) {
        if (attempt) attempt = { ...attempt, retryReady: false };
        return;
      }
      attempt = undefined;
      setSavedIntent(intent);
      report(value);
    };
    cardWrites.set(intent, null);
    busy.current = true;
    setSaving(true);
    setMessage("");
    try {
      const trimmedTitle = title.trim();
      if (mode === "new" && !trimmedTitle) throw new Error("Enter a name for the new deck.");
      if (mode === "existing" && !deckId) throw new Error("Choose a deck first.");
      const entry =
        attempt?.entry ??
        buildAddToDeckEntry(
          { ...card, oracleId: await resolveOracleId() },
          mode === "new" ? "mainboard" : board,
          Number(quantity),
        );
      if (mode === "new") {
        const directory = await readDeckDirectory();
        const confirmed = attempt && (await findCreatedDeck(directory, trimmedTitle, entry));
        if (confirmed) {
          confirm(`Added to “${confirmed.version.title}”.`);
          return;
        }
        if (checking && attempt) {
          attempt = { ...attempt, retryReady: true };
          report(retryMessage);
          return;
        }
        if (!currentForm()) return;
        attempt = { entry, retryReady: false };
        parseWire(
          deckDocumentResponseSchema,
          await writeApiJson("/api/decks", {
            method: "POST",
            writeToken,
            body: { title: trimmedTitle, initialEntry: entry, expectedCatalogReview: directory.catalogReview },
          }),
        );
        confirm(`Added to new deck “${trimmedTitle}” on the Mainboard.`);
      } else {
        const { document, catalogReview } = await readDeck(deckId);
        if (attempt && hasAddedEntry(document, entry)) {
          confirm(`Added to “${document.version.title}”.`);
          return;
        }
        const expectedHead = attempt?.expectedHead ?? document.version.versionId;
        if (expectedHead !== document.version.versionId) {
          attempt = undefined;
          report("The deck changed since this add. Review the current deck before starting another add.");
          return;
        }
        if (checking && attempt) {
          attempt = { ...attempt, retryReady: true };
          report(retryMessage);
          return;
        }
        if (!currentForm()) return;
        attempt = { entry, expectedHead, retryReady: false };
        parseWire(
          deckDocumentResponseSchema,
          await writeApiJson(`/api/decks/${deckId}/versions`, {
            method: "POST",
            writeToken,
            body: {
              document: appendAddToDeckEntry(document, entry),
              expectedActiveVersionId: expectedHead,
              expectedCatalogReview: catalogReview,
            },
          }),
        );
        confirm(
          `Added to “${document.version.title}” on the ${addToDeckBoards.find(([value]) => value === board)?.[1] ?? "selected board"}.`,
        );
      }
    } catch (error) {
      if (mode === "existing" && error instanceof ApiError && error.status === 404) {
        attempt = undefined;
        report("This deck is no longer available. Choose another deck.");
        return;
      }
      if (
        !recovering &&
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
      ) {
        attempt = undefined;
      }
      if (attempt) attempt = { ...attempt, retryReady: false };
      const failure = (error as Error).message;
      report(attempt ? `${failure}. ${unconfirmedMessage}` : failure);
    } finally {
      if (attempt) cardWrites.set(intent, attempt);
      else cardWrites.delete(intent);
      busy.current = false;
      setSaving(false);
    }
  };

  const closeMenu = () => {
    setOpen(false);
    const kept = returnFocus.current;
    returnFocus.current = null;
    (kept?.isConnected ? kept : trigger.current)?.focus();
  };

  const openMenu = (anchor: { x: number; y: number } | null = null) => {
    document.dispatchEvent(new CustomEvent(addToDeckOpenEvent, { detail: actionId }));
    returnFocus.current = trigger.current;
    setMenuAnchor(anchor);
    setMenuTriggerRect(anchor ? null : (trigger.current?.getBoundingClientRect() ?? null));
    setOpen(true);
    setMode("menu");
    setMessage("");
  };

  const closeContextMenu = (restoreFocus?: boolean) => {
    setOpen(false);
    if (!restoreFocus) return;
    const kept = returnFocus.current;
    (kept?.isConnected ? kept : trigger.current)?.focus();
  };

  const openForm = (nextMode: "new" | "existing" | "wishlist") => {
    setOpen(true);
    setMode(nextMode);
    setMessage("");
  };

  const openWishlist = (
    anchor: { x: number; y: number } | null = null,
    returnElement: HTMLElement | null | undefined = undefined,
  ) => {
    document.dispatchEvent(new CustomEvent(addToDeckOpenEvent, { detail: actionId }));
    returnFocus.current = returnElement !== undefined ? returnElement : (wishlistTrigger.current ?? trigger.current);
    setMenuAnchor(anchor);
    setOpen(true);
    setMode("wishlist");
    setMessage("");
  };

  useImperativeHandle(ref, () => ({
    openAt: (x, y) => openMenu({ x, y }),
    openWishlistAt: (x, y, returnElement) =>
      openWishlist({ x, y }, returnElement ?? trigger.current ?? wishlistTrigger.current),
  }));

  const heading = mode === "wishlist" ? "Add to wishlist" : "Add to deck";
  // A modal <dialog> sits in the top layer, so content portaled to <body> would render behind it.
  const portalRoot = trigger.current?.closest<HTMLElement>("dialog[open]") ?? document.body;

  return (
    <div className={`add-to-deck${compact ? " add-to-deck--compact" : ""}`}>
      {!menuOnly && (
        <button
          ref={trigger}
          type="button"
          className="add-to-deck-trigger"
          disabled={!compact && refusal !== undefined}
          aria-describedby={!compact && refusal ? refusalId : undefined}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={hideWishlist ? `Add ${card.cardName} to a deck` : `Add ${card.cardName} to a deck or wishlist`}
          onClick={() => {
            if (open) {
              closeMenu();
              return;
            }
            openMenu();
          }}
        >
          <Icon name="plus" className="ui-icon--label" />
          {!compact && <span>Add to deck</span>}
        </button>
      )}
      {!menuOnly && !compact && onAddToBinder && (
        <button
          type="button"
          className="add-to-deck-trigger"
          disabled={refusal !== undefined || !card.printingId || !card.finish}
          aria-describedby={refusal ? refusalId : undefined}
          onClick={onAddToBinder}
        >
          Add to binder
        </button>
      )}
      {!menuOnly && !compact && !hideWishlist && (
        <button
          ref={wishlistTrigger}
          type="button"
          className="add-to-deck-trigger"
          disabled={refusal !== undefined}
          aria-describedby={refusal ? refusalId : undefined}
          aria-expanded={open && mode === "wishlist"}
          onClick={() => openWishlist()}
        >
          Add to wishlist
        </button>
      )}
      {!menuOnly && !compact && refusal && (
        <p className="add-to-deck-note" id={refusalId}>
          {refusal}
        </p>
      )}
      {open &&
        mode === "menu" &&
        createPortal(
          <ContextMenu
            label={`Add ${card.cardName}`}
            x={menuAnchor?.x ?? menuTriggerRect?.left ?? 0}
            y={menuAnchor?.y ?? menuTriggerRect?.bottom ?? 0}
            anchor={menuAnchor ? undefined : (menuTriggerRect ?? undefined)}
            opener={trigger.current}
            actions={
              refusal
                ? [{ label: refusal, disabled: true, onSelect: () => {} }]
                : [
                    { label: "Add to new deck…", onSelect: () => openForm("new") },
                    { label: "Add to existing deck…", onSelect: () => openForm("existing") },
                    ...(compact && onAddToBinder
                      ? [
                          {
                            label: "Add to binder…",
                            disabled: !card.printingId,
                            onSelect: onAddToBinder,
                          },
                        ]
                      : []),
                    ...(hideWishlist ? [] : [{ label: "Add to wishlist…", onSelect: () => openForm("wishlist") }]),
                  ]
            }
            onClose={closeContextMenu}
          />,
          portalRoot,
        )}
      {open &&
        mode !== "menu" &&
        createPortal(
          <div
            ref={panel}
            className="add-to-deck-panel"
            style={panelPosition}
            role="dialog"
            aria-label={`Add ${card.cardName} to a deck or wishlist`}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                closeMenu();
              }
            }}
          >
            <div className="add-to-deck-panel-heading">
              <strong>{heading}</strong>
              <button type="button" aria-label="Close add menu" onClick={closeMenu}>
                <Icon name="close" className="ui-icon--button" />
              </button>
            </div>
            {mode === "wishlist" && (
              <AddToWishlistStep
                card={card.anyPrinting ? { cardName: card.cardName, oracleId: card.oracleId } : card}
                writeToken={writeToken}
                busy={busy}
                resolveOracleId={resolveOracleId}
              />
            )}
            {mode === "new" && (
              <div className="add-to-deck-form">
                <label>
                  Deck name
                  <input
                    autoFocus
                    disabled={saving}
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    maxLength={DECK_TITLE_MAX_LENGTH}
                  />
                </label>
                <label>
                  Quantity
                  <input
                    type="number"
                    min="1"
                    max="10000"
                    disabled={saving}
                    value={quantity}
                    onChange={(event) => setQuantity(event.target.value)}
                  />
                </label>
                <p className="add-to-deck-note">This card will be added to the Mainboard.</p>
                <div className="add-to-deck-form-actions">
                  <button type="button" className="secondary-button" disabled={saving} onClick={() => setMode("menu")}>
                    Back
                  </button>
                  <button
                    type="button"
                    className="primary-button"
                    disabled={saving || saved}
                    onClick={() => void submit()}
                  >
                    {saving
                      ? "Adding…"
                      : pending?.retryReady
                        ? "Retry add"
                        : pending
                          ? "Check saved result"
                          : "Create and add"}
                  </button>
                </div>
              </div>
            )}
            {mode === "existing" && (
              <div className="add-to-deck-form">
                {!loading && !directoryError && decks.length === 0 ? (
                  <>
                    <p className="add-to-deck-note">No decks yet.</p>
                    <div className="add-to-deck-form-actions">
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={saving}
                        onClick={() => setMode("menu")}
                      >
                        Back
                      </button>
                      <button type="button" className="primary-button" autoFocus onClick={() => openForm("new")}>
                        Create a new deck
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <label>
                      Deck
                      <select
                        autoFocus
                        value={deckId}
                        onChange={(event) => setDeckId(event.target.value)}
                        disabled={loading || saving || decks.length === 0}
                      >
                        <option value="">{loading ? "Loading decks…" : "Choose a deck"}</option>
                        {decks.map((deck) => (
                          <option key={deck.deckId} value={deck.deckId}>
                            {deck.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    {directoryError && (
                      <p className="add-to-deck-message" role="alert">
                        {directoryError}
                      </p>
                    )}
                    <label>
                      Board
                      <select
                        disabled={saving}
                        value={board}
                        onChange={(event) => setBoard(event.target.value as DeckBoard)}
                      >
                        {addToDeckBoards.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Quantity
                      <input
                        type="number"
                        min="1"
                        max="10000"
                        disabled={saving}
                        value={quantity}
                        onChange={(event) => setQuantity(event.target.value)}
                      />
                    </label>
                    <div className="add-to-deck-form-actions">
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={saving}
                        onClick={() => setMode("menu")}
                      >
                        Back
                      </button>
                      <button
                        type="button"
                        className="primary-button"
                        disabled={loading || saving || saved || !deckId}
                        onClick={() => void submit()}
                      >
                        {loading || saving
                          ? "Adding…"
                          : pending?.retryReady
                            ? "Retry add"
                            : pending
                              ? "Check saved result"
                              : "Add card"}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
            {mode !== "wishlist" && message && (
              <p className="add-to-deck-message" role={message.startsWith("Added") ? "status" : "alert"}>
                {message}
              </p>
            )}
          </div>,
          portalRoot,
        )}
    </div>
  );
}
