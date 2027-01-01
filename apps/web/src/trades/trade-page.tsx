import type { DeckPrintingOption, TradeRow } from "@mtg-tool/shared";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { buildApiQuery, readApiJson } from "../api/client.js";
import { requireBrowserResult } from "../cards/printing-wire.js";
import { SetIcon } from "../cards/set-icon.js";
import type { ConstructionCard } from "../decks/construction-entry.js";
import { DeckBoxMenu } from "../decks/deck-box-menu.js";
import { DeckCommanderSearchOverlay } from "../decks/deck-construction-search.js";
import { useDialogFocusTrap } from "../decks/dialog-focus.js";
import { PrintingPicker } from "../decks/printing-picker.js";
import { localImageSource } from "../image-source.js";
import { ContextMenu } from "../shared/context-menu.js";
import { FinishOverlay } from "../shared/finish-overlay.js";
import { finishLabel } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import {
  cardCountText,
  centsToPriceInput,
  formatCents,
  parsePriceInput,
  TRADE_MAX_QUANTITY,
  TRADE_MAX_ROWS,
  TRADE_ROW_LIMIT_TEXT,
  tradeDifferenceText,
  tradeNameProblem,
  tradeRowKey,
  type TradeSideKey,
  tradeSideCards,
  tradeSideLabel,
  tradeSideTotals,
  tradeUnpricedText,
} from "./trade-model.js";
import { useTradePrices } from "./trade-prices.js";
import type { TradeSession } from "./trade-session.js";
import "./trades.css";

type RowMenu = {
  side: TradeSideKey;
  key: string;
  row: TradeRow;
  x: number;
  y: number;
  anchor?: { top: number; right: number; bottom: number };
  focusLast?: boolean;
};
type HeaderMenu = {
  x: number;
  y: number;
  anchor?: { top: number; right: number; bottom: number };
  focusLast?: boolean;
};
type PickerState =
  | { kind: "add"; side: TradeSideKey; card: { oracleId: string; cardName: string } }
  | {
      kind: "change";
      side: TradeSideKey;
      key: string;
      oracleId: string;
      currentPrintingId: string;
      currentFinish: TradeRow["finish"];
      cardName: string;
    };

const priceFieldError = "Enter a price like 5 or 5.50, up to $1,000,000.00.";

/** The row's small picture; single-faced printings keep their full-card scan under face -1. */
function TradeThumb({ printingId, finish }: { printingId: string; finish: TradeRow["finish"] }) {
  const [face, setFace] = useState<0 | -1 | "missing">(0);
  return (
    <div className="trade-row-thumb">
      {face !== "missing" ? (
        <img
          src={localImageSource(printingId, face, "small")}
          alt=""
          loading="lazy"
          draggable={false}
          onError={() => setFace(face === 0 ? -1 : "missing")}
        />
      ) : (
        <span className="trade-thumb-missing" role="img" aria-label="No sourced artwork">
          <Icon name="picture" />
        </span>
      )}
      <FinishOverlay finish={finish} />
    </div>
  );
}

function PriceEditor({
  row,
  onSave,
  onClose,
}: {
  row: TradeRow;
  onSave: (cents: number | null) => void;
  onClose: (restoreFocus: boolean) => void;
}) {
  const [text, setText] = useState(() => centsToPriceInput(row.customPriceCents));
  const [before] = useState(row.customPriceCents);
  const [error, setError] = useState("");
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const change = (raw: string) => {
    setText(raw);
    const parsed = parsePriceInput(raw);
    if (parsed.kind === "invalid") {
      setError(priceFieldError);
      return false;
    }
    setError("");
    onSave(parsed.kind === "empty" ? null : parsed.cents);
    return true;
  };
  return (
    <div className="trade-price-editor">
      <span className="trade-price-prefix" aria-hidden="true">
        $
      </span>
      <input
        ref={input}
        type="text"
        inputMode="decimal"
        className="trade-price-input"
        aria-label={`Price per copy for ${row.cardName}`}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
        value={text}
        onChange={(event) => change(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            if (!error) onClose(true);
          } else if (event.key === "Escape") {
            event.stopPropagation();
            onSave(before);
            onClose(true);
          }
        }}
        onBlur={() => {
          if (!error) onClose(false);
        }}
      />
      {error && (
        <span id={errorId} className="trade-field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

function CashField({
  sideKey,
  cashCents,
  onCash,
}: {
  sideKey: TradeSideKey;
  cashCents: number | null;
  onCash: (cents: number | null) => void;
}) {
  const [text, setText] = useState(() => centsToPriceInput(cashCents));
  const [error, setError] = useState("");
  const textRef = useRef(text);
  textRef.current = text;
  const errorId = useId();
  useEffect(() => {
    const parsed = parsePriceInput(textRef.current);
    const matches =
      (parsed.kind === "empty" && cashCents === null) || (parsed.kind === "valid" && parsed.cents === cashCents);
    if (!matches) {
      setText(centsToPriceInput(cashCents));
      setError("");
    }
  }, [cashCents]);
  return (
    <div className="trade-cash-field">
      <label>
        <span className="trade-cash-label">Cash</span>
        <span className="trade-cash-input-wrap">
          <span className="trade-price-prefix" aria-hidden="true">
            $
          </span>
          <input
            type="text"
            inputMode="decimal"
            className="trade-cash-input"
            aria-label={`${tradeSideLabel(sideKey)} cash`}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? errorId : undefined}
            value={text}
            onChange={(event) => {
              const raw = event.currentTarget.value;
              setText(raw);
              const parsed = parsePriceInput(raw);
              if (parsed.kind === "invalid") {
                setError(priceFieldError);
                return;
              }
              setError("");
              onCash(parsed.kind === "empty" ? null : parsed.cents);
            }}
          />
        </span>
      </label>
      {error && (
        <span id={errorId} className="trade-field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

function TradePrintingDialog({
  picker,
  onChoose,
  onClose,
  returnFocus,
}: {
  picker: PickerState;
  onChoose: (option: DeckPrintingOption) => Promise<string>;
  onClose: () => void;
  returnFocus: () => HTMLElement | null;
}) {
  const dialog = useRef<HTMLElement>(null);
  const close = useRef<(() => void) | null>(null);
  useDialogFocusTrap(dialog, true, () => close.current?.(), { returnFocus, lockBodyScroll: true });
  return (
    <PrintingPicker
      cardName={picker.kind === "add" ? picker.card.cardName : picker.cardName}
      oracleId={picker.kind === "add" ? picker.card.oracleId : picker.oracleId}
      currentPrintingId={picker.kind === "change" ? picker.currentPrintingId : undefined}
      currentFinish={picker.kind === "change" ? picker.currentFinish : undefined}
      onChoose={onChoose}
      onClose={onClose}
      closeRef={close}
      boxRef={dialog}
    />
  );
}

/** One saved trade: both sides, prices, the always-visible summary and every change saved by itself. */
export function TradePage({
  session,
  onBack,
  onDeleted,
}: {
  session: TradeSession;
  onBack: () => void;
  onDeleted: () => void;
}) {
  const state = useSyncExternalStore(session.subscribe, session.getState);
  const trade = state.trade;
  const prices = useTradePrices(trade);
  const [headerMenu, setHeaderMenu] = useState<HeaderMenu | null>(null);
  const [rowMenu, setRowMenu] = useState<RowMenu | null>(null);
  const [searchSide, setSearchSide] = useState<TradeSideKey | null>(null);
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleError, setTitleError] = useState("");
  const [clearOpen, setClearOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [priceEdit, setPriceEdit] = useState<{ side: TradeSideKey; key: string } | null>(null);
  const [undoNotice, setUndoNotice] = useState<{ side: TradeSideKey; row: TradeRow; index: number } | null>(null);
  const [pageMessage, setPageMessage] = useState("");
  const headerOpener = useRef<HTMLElement | null>(null);
  const rowOpener = useRef<HTMLElement | null>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const addButtons = useRef<Record<TradeSideKey, HTMLButtonElement | null>>({ give: null, get: null });
  const focusAfterRemove = useRef<{ side: TradeSideKey; nextKey: string | null } | null>(null);

  useEffect(() => {
    if (titleEditing) {
      titleInput.current?.focus();
      titleInput.current?.select();
    }
  }, [titleEditing]);

  useEffect(() => {
    if (!trade) return;
    const pending = focusAfterRemove.current;
    if (!pending) return;
    focusAfterRemove.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const rowKey = pending.nextKey;
    const row = rowKey
      ? document.querySelector<HTMLElement>(
          `.trades-page [data-trade-side="${pending.side}"] [data-trade-row="${rowKey}"]`,
        )
      : null;
    const target = row?.querySelector<HTMLElement>(".deck-box-menu__trigger") ?? addButtons.current[pending.side];
    target?.focus({ preventScroll: Boolean(row) });
  }, [trade]);

  const openHeaderMenu = (opener: HTMLElement, next: HeaderMenu) => {
    headerOpener.current = opener;
    setHeaderMenu((current) => (next.anchor && current ? null : next));
  };
  const closeHeaderMenu = (restoreFocus = true) => {
    if (restoreFocus) headerOpener.current?.focus({ preventScroll: true });
    setHeaderMenu(null);
  };
  const openRowMenu = (
    opener: HTMLElement | null,
    side: TradeSideKey,
    row: TradeRow,
    next: Omit<RowMenu, "side" | "row" | "key">,
  ) => {
    rowOpener.current = opener;
    const key = tradeRowKey(row);
    setRowMenu((current) =>
      next.anchor && current?.side === side && current.key === key ? null : { ...next, side, row, key },
    );
  };
  const closeRowMenu = (restoreFocus = true) => {
    if (restoreFocus) rowOpener.current?.focus({ preventScroll: true });
    setRowMenu(null);
  };

  const startTitleEdit = () => {
    if (!trade) return;
    setTitleDraft(trade.name);
    setTitleError("");
    setTitleEditing(true);
  };
  const saveTitle = () => {
    const problem = tradeNameProblem(titleDraft);
    if (problem) {
      setTitleError(problem);
      return;
    }
    session.renameLocal(titleDraft.trim().normalize("NFC"));
    setTitleEditing(false);
    setTitleError("");
  };

  const removeRow = (side: TradeSideKey, key: string) => {
    if (!trade) return;
    const rows = trade[side].rows;
    const index = rows.findIndex((row) => tradeRowKey(row) === key);
    if (index < 0) return;
    const next = rows[index + 1] ?? rows[index - 1];
    focusAfterRemove.current = { side, nextKey: next ? tradeRowKey(next) : null };
    const removed = session.removeRow(side, key);
    if (removed) setUndoNotice({ side, row: removed.row, index: removed.index });
    if (priceEdit?.side === side && priceEdit.key === key) setPriceEdit(null);
  };

  const resolveOracleId = async (row: TradeRow): Promise<string | undefined> => {
    const cached = prices.oracleIdOf(row.printingId);
    if (cached) return cached;
    try {
      const body = await readApiJson(
        `/api/cards/printings${buildApiQuery({ printingId: row.printingId, scope: "printing", currency: "USD" })}`,
      );
      const result = requireBrowserResult(body);
      const cardOracle = (result.card as { oracleId?: unknown }).oracleId;
      if (typeof cardOracle === "string" && cardOracle) return cardOracle;
      for (const variant of result.variants) {
        const value = (variant as { oracleId?: unknown }).oracleId;
        if (typeof value === "string" && value) return value;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const openChangePrinting = async (side: TradeSideKey, row: TradeRow) => {
    setPageMessage("");
    const oracleId = await resolveOracleId(row);
    if (!oracleId) {
      setPageMessage("Change printing is unavailable because the card data no longer knows this printing.");
      return;
    }
    setPicker({
      kind: "change",
      side,
      key: tradeRowKey(row),
      oracleId,
      currentPrintingId: row.printingId,
      currentFinish: row.finish,
      cardName: row.cardName,
    });
  };

  const choosePrinting = (option: DeckPrintingOption): Promise<string> => {
    if (!picker) return Promise.resolve("The printing could not be chosen.");
    if (!option.finish) return Promise.resolve("Choose a printing with a known finish.");
    if (picker.kind === "add") {
      session.addCard(picker.side, {
        printingId: option.printingId,
        finish: option.finish,
        quantity: 1,
        customPriceCents: null,
        cardName: option.canonicalName,
        setCode: option.setCode,
        collectorNumber: option.collectorNumber,
      });
      return Promise.resolve("");
    }
    const currentSide = session.getState().trade?.[picker.side];
    const old = currentSide?.rows.find((row) => tradeRowKey(row) === picker.key);
    if (!old) return Promise.resolve("The card is no longer in this trade.");
    session.replacePrinting(picker.side, picker.key, {
      ...old,
      printingId: option.printingId,
      finish: option.finish,
      cardName: option.canonicalName,
      setCode: option.setCode,
      collectorNumber: option.collectorNumber,
    });
    return Promise.resolve("");
  };

  const confirmDelete = async () => {
    setDeleteBusy(true);
    setDeleteError("");
    const problem = await session.deleteTrade();
    setDeleteBusy(false);
    if (problem) return setDeleteError(problem);
    onDeleted();
  };

  const back = (
    <button
      type="button"
      className="back-to-directory deck-back-button trades-back"
      aria-label="Back to trades"
      title="Back to trades"
      onClick={onBack}
    >
      <Icon name="back" className="back-arrow-icon" />
    </button>
  );

  if (!trade) {
    if (state.unavailable === "deleted") {
      return (
        <section className="decks-screen decks-screen--detail trades-page">
          <div className="trades-title-row">{back}</div>
          <section className="empty-state">
            <h1>This trade was deleted.</h1>
            <button type="button" className="secondary-button" onClick={onBack}>
              See all trades
            </button>
          </section>
        </section>
      );
    }
    if (state.unavailable === "damaged") {
      return (
        <section className="decks-screen decks-screen--detail trades-page">
          <div className="trades-title-row">{back}</div>
          <section className="empty-state">
            <h1>This trade could not be opened</h1>
            <p>{state.readError}</p>
            <button type="button" className="secondary-button" onClick={onBack}>
              See all trades
            </button>
          </section>
        </section>
      );
    }
    if (state.unavailable === "error") {
      return (
        <section className="decks-screen decks-screen--detail trades-page">
          <div className="trades-title-row">{back}</div>
          <section className="empty-state">
            <h1>This trade could not be read</h1>
            <p>{state.readError}</p>
            <div className="trades-error-actions">
              <button type="button" className="secondary-button" onClick={() => void session.load()}>
                Try again
              </button>
              <button type="button" className="secondary-button" onClick={onBack}>
                See all trades
              </button>
            </div>
          </section>
        </section>
      );
    }
    return (
      <section className="decks-screen decks-screen--detail trades-page">
        <div className="trades-title-row">{back}</div>
        <p role="status">Loading trade…</p>
      </section>
    );
  }

  const giveTotals = tradeSideTotals(trade.give, prices.priceOf);
  const getTotals = tradeSideTotals(trade.get, prices.priceOf);
  const totalsReady = !prices.loading && !prices.error;
  const difference = totalsReady ? tradeDifferenceText(giveTotals.cents, getTotals.cents) : "";

  const priceDisplay = (row: TradeRow) => {
    if (row.customPriceCents !== null) return formatCents(row.customPriceCents * row.quantity);
    const market: number | null | undefined = prices.priceOf(row);
    if (market === undefined) return prices.error ? "No price" : "";
    if (market === null) return "No price";
    return formatCents(market * row.quantity);
  };

  const renderSide = (sideKey: TradeSideKey) => {
    const side = trade[sideKey];
    const label = tradeSideLabel(sideKey);
    const totals = sideKey === "give" ? giveTotals : getTotals;
    const atLimit = side.rows.length >= TRADE_MAX_ROWS;
    return (
      <section key={sideKey} className="trade-side" data-trade-side={sideKey} aria-label={label}>
        <div className="trade-side-head">
          <h2>
            {label} <span className="trade-side-count">{cardCountText(tradeSideCards(side))}</span>
          </h2>
          <button
            type="button"
            ref={(element) => {
              addButtons.current[sideKey] = element;
            }}
            className="secondary-button trade-add-card"
            disabled={atLimit}
            title={atLimit ? TRADE_ROW_LIMIT_TEXT : undefined}
            aria-describedby={atLimit ? `trade-row-limit-${sideKey}` : undefined}
            onClick={() => {
              setPageMessage("");
              setSearchSide(sideKey);
            }}
          >
            Add card
          </button>
        </div>
        {atLimit && (
          <p id={`trade-row-limit-${sideKey}`} className="trade-row-limit">
            {TRADE_ROW_LIMIT_TEXT}
          </p>
        )}
        {side.rows.length > 0 ? (
          <ul className="trade-rows">
            {side.rows.map((row) => {
              const key = tradeRowKey(row);
              const thumbKey = `${sideKey}:${key}`;
              const editingPrice = priceEdit?.side === sideKey && priceEdit.key === key;
              const heading = priceDisplay(row);
              const menuId = `trade-row-menu-${sideKey}-${row.printingId}-${row.finish}`;
              return (
                <li
                  key={key}
                  className="trade-row"
                  data-trade-row={key}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const trigger = event.currentTarget.querySelector<HTMLButtonElement>(".deck-box-menu__trigger");
                    trigger?.focus({ preventScroll: true });
                    openRowMenu(trigger ?? null, sideKey, row, { x: event.clientX, y: event.clientY });
                  }}
                >
                  <div className="trade-row-main">
                    <TradeThumb printingId={row.printingId} finish={row.finish} />
                    <div className="trade-row-info">
                      <span className="trade-row-name">{row.cardName}</span>
                      <span className="trade-row-meta">
                        <SetIcon setCode={row.setCode} />
                        <span>
                          {row.setCode.toUpperCase()} {row.collectorNumber}
                        </span>
                        {row.finish !== "nonfoil" && (
                          <span className="trade-row-finish">{finishLabel(row.finish)}</span>
                        )}
                      </span>
                    </div>
                    <div className="trade-row-quantity">
                      <button
                        type="button"
                        className="trade-step"
                        aria-label={`Decrease ${row.cardName} quantity`}
                        disabled={row.quantity <= 1}
                        onClick={() => session.changeQuantity(sideKey, key, -1)}
                      >
                        <Icon name="minus" className="ui-icon--button" />
                      </button>
                      <span className="trade-quantity" aria-label={`${row.cardName} quantity`}>
                        {row.quantity}
                      </span>
                      <button
                        type="button"
                        className="trade-step"
                        aria-label={`Increase ${row.cardName} quantity`}
                        disabled={row.quantity >= TRADE_MAX_QUANTITY}
                        onClick={() => session.changeQuantity(sideKey, key, 1)}
                      >
                        <Icon name="plus" className="ui-icon--button" />
                      </button>
                    </div>
                    <div className="trade-row-price">
                      {editingPrice ? (
                        <PriceEditor
                          key={thumbKey}
                          row={row}
                          onSave={(cents) => session.setCustomPrice(sideKey, key, cents)}
                          onClose={(restoreFocus) => {
                            setPriceEdit(null);
                            if (restoreFocus) rowOpener.current?.focus({ preventScroll: true });
                          }}
                        />
                      ) : (
                        <>
                          <span className={`trade-price${heading === "No price" ? " trade-no-price" : ""}`}>
                            {heading}
                          </span>
                          {row.customPriceCents !== null && <span className="trade-row-own">Your price</span>}
                        </>
                      )}
                    </div>
                    <DeckBoxMenu
                      title={row.cardName}
                      menuId={menuId}
                      expanded={rowMenu?.side === sideKey && rowMenu.key === key}
                      onSurface
                      onOpen={(trigger, focusLast) => {
                        const rect = trigger.getBoundingClientRect();
                        openRowMenu(trigger, sideKey, row, {
                          x: rect.right,
                          y: rect.bottom,
                          anchor: { top: rect.top, right: rect.right, bottom: rect.bottom },
                          focusLast,
                        });
                      }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="trade-side-empty">No cards yet.</p>
        )}
        <CashField sideKey={sideKey} cashCents={side.cashCents} onCash={(cents) => session.setCash(sideKey, cents)} />
        <div className="trade-side-total" aria-label={`${label} total`}>
          {prices.loading || prices.error ? null : (
            <>
              {(totals.hasAmount || totals.unpricedCards === 0) && (
                <strong className="trade-total-amount">{formatCents(totals.cents)}</strong>
              )}
              {(totals.hasAmount || totals.unpricedCards === 0) && totals.unpricedCards > 0 && " "}
              {totals.unpricedCards > 0 && (
                <span className="trade-total-note">{tradeUnpricedText(totals.unpricedCards)}</span>
              )}
            </>
          )}
        </div>
      </section>
    );
  };

  const summaryContent = totalsReady ? (
    <>
      <span>You give {formatCents(giveTotals.cents)}</span>
      <span>You get {formatCents(getTotals.cents)}</span>
      <strong>{difference}</strong>
    </>
  ) : null;

  return (
    <section className="decks-screen decks-screen--detail trades-page">
      <div className="trades-page-head">
        <div className="trades-page-title">
          {back}
          <div className="deck-title-row">
            <h1 className="deck-page-title">
              {titleEditing ? (
                <span className="deck-title-editor">
                  <input
                    ref={titleInput}
                    aria-label="Trade name"
                    maxLength={100}
                    aria-invalid={Boolean(titleError)}
                    aria-describedby={titleError ? "trade-title-error" : undefined}
                    value={titleDraft}
                    onChange={(event) => setTitleDraft(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        saveTitle();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        setTitleEditing(false);
                        setTitleError("");
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="deck-title-edit"
                    aria-label="Save trade name"
                    title="Save trade name"
                    onClick={saveTitle}
                  >
                    <span aria-hidden="true">
                      <Icon name="check" className="ui-icon--button" />
                    </span>
                  </button>
                  <button
                    type="button"
                    className="deck-title-edit"
                    aria-label="Cancel trade name edit"
                    title="Cancel"
                    onClick={() => {
                      setTitleEditing(false);
                      setTitleError("");
                    }}
                  >
                    <span aria-hidden="true">
                      <Icon name="close" className="ui-icon--button" />
                    </span>
                  </button>
                </span>
              ) : (
                trade.name
              )}
            </h1>
            {!titleEditing && (
              <button
                type="button"
                className="deck-title-edit"
                aria-label="Edit trade name"
                title="Edit trade name"
                onClick={startTitleEdit}
              >
                <span aria-hidden="true">
                  <Icon name="pencil" className="ui-icon--button" />
                </span>
              </button>
            )}
          </div>
        </div>
        <div className="decks-actions">
          <button
            type="button"
            className="secondary-button deck-actions-trigger"
            aria-label="Trade actions"
            aria-haspopup="menu"
            aria-expanded={Boolean(headerMenu)}
            onClick={(event) => {
              const { top, right, bottom } = event.currentTarget.getBoundingClientRect();
              openHeaderMenu(event.currentTarget, { x: right, y: bottom, anchor: { top, right, bottom } });
            }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              const { top, right, bottom } = event.currentTarget.getBoundingClientRect();
              openHeaderMenu(event.currentTarget, {
                x: right,
                y: bottom,
                anchor: { top, right, bottom },
                focusLast: event.key === "ArrowUp",
              });
            }}
          >
            <Icon name="dots" className="ui-icon--button" />
          </button>
        </div>
      </div>
      {titleError && titleEditing && (
        <p id="trade-title-error" role="alert">
          {titleError}
        </p>
      )}
      <div className="trades-notices">
        {state.notice && (
          <p className="trade-notice" role="alert">
            {state.notice}
          </p>
        )}
        {state.readError && (
          <p className="trade-notice" role="alert">
            The latest trade could not be read. {state.readError}
          </p>
        )}
        {state.saveState === "failed" && (
          <div className="deck-save-failure" role="alert">
            <span>Not saved: {state.saveError}</span>
            <button type="button" className="secondary-button" onClick={() => void session.retry()}>
              Try again
            </button>
          </div>
        )}
        {prices.error && (
          <div className="deck-save-failure trade-prices-error" role="alert">
            <span>{prices.error}</span>
            <button type="button" className="secondary-button" onClick={prices.retry}>
              Try again
            </button>
          </div>
        )}
        {pageMessage && (
          <p className="trade-notice" role="alert">
            {pageMessage}
          </p>
        )}
      </div>
      <div className="trades-columns">
        {renderSide("give")}
        {renderSide("get")}
      </div>
      <div className="trade-summary" aria-label="Trade summary" aria-live="polite">
        {summaryContent}
      </div>
      {headerMenu && (
        <ContextMenu
          label="Trade actions"
          x={headerMenu.x}
          y={headerMenu.y}
          anchor={headerMenu.anchor}
          focusLast={headerMenu.focusLast}
          opener={headerOpener.current}
          actions={[
            { label: "Rename", onSelect: startTitleEdit },
            { label: "Clear all cards", onSelect: () => setClearOpen(true) },
            {
              label: "Delete",
              danger: true,
              onSelect: () => {
                setDeleteError("");
                setDeleteOpen(true);
              },
            },
          ]}
          onClose={closeHeaderMenu}
        />
      )}
      {rowMenu && (
        <ContextMenu
          id={`trade-row-menu-${rowMenu.side}-${rowMenu.row.printingId}-${rowMenu.row.finish}`}
          label={`${rowMenu.row.cardName} actions`}
          x={rowMenu.x}
          y={rowMenu.y}
          anchor={rowMenu.anchor}
          focusLast={rowMenu.focusLast}
          opener={rowOpener.current}
          actions={[
            {
              label: "Change printing",
              onSelect: () => void openChangePrinting(rowMenu.side, rowMenu.row),
            },
            {
              label: "Set your own price",
              onSelect: () => setPriceEdit({ side: rowMenu.side, key: rowMenu.key }),
            },
            { label: "Remove", onSelect: () => removeRow(rowMenu.side, rowMenu.key) },
          ]}
          onClose={closeRowMenu}
        />
      )}
      {searchSide && (
        <DeckCommanderSearchOverlay
          deckId={trade.id}
          busy={false}
          onClose={() => setSearchSide(null)}
          onAdd={(card: ConstructionCard) => {
            const side = searchSide;
            setSearchSide(null);
            setPicker({ kind: "add", side, card: { oracleId: card.oracleId, cardName: card.canonicalName } });
            return true;
          }}
          onError={setPageMessage}
          returnFocus={() => addButtons.current[searchSide]}
          label="Add a card"
          searchLabel="Search cards to add"
          placeholder="Search cards"
          closeLabel="Close card search"
          candidatesLabel="Card candidates"
          inputId="trade-card-search"
        />
      )}
      {picker && (
        <TradePrintingDialog
          picker={picker}
          onChoose={choosePrinting}
          onClose={() => setPicker(null)}
          returnFocus={() =>
            picker.kind === "add"
              ? addButtons.current[picker.side]
              : rowOpener.current?.isConnected
                ? rowOpener.current
                : addButtons.current[picker.side]
          }
        />
      )}
      {clearOpen && (
        <SheetDialog title="Clear all cards?" onClose={() => setClearOpen(false)}>
          <p>Both sides will be empty.</p>
          <SheetActions>
            <button type="button" className="sheet-text-button" onClick={() => setClearOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="sheet-danger"
              onClick={() => {
                session.clearAll();
                setPriceEdit(null);
                setUndoNotice(null);
                setClearOpen(false);
              }}
            >
              Clear
            </button>
          </SheetActions>
        </SheetDialog>
      )}
      {deleteOpen && (
        <SheetDialog title="Delete trade?" subtitle={trade.name} busy={deleteBusy} onClose={() => setDeleteOpen(false)}>
          <p>This removes the saved trade and its cards.</p>
          {deleteError && <p role="alert">{deleteError}</p>}
          <SheetActions>
            <button
              type="button"
              className="sheet-text-button"
              disabled={deleteBusy}
              onClick={() => setDeleteOpen(false)}
            >
              Cancel
            </button>
            <button type="button" className="sheet-danger" disabled={deleteBusy} onClick={() => void confirmDelete()}>
              {deleteBusy ? "Deleting…" : "Delete"}
            </button>
          </SheetActions>
        </SheetDialog>
      )}
      {undoNotice && (
        <div className="deck-undo-toast deck-action-notice trade-undo" role="status" aria-live="polite">
          <span>Removed {undoNotice.row.cardName}.</span>
          <button
            type="button"
            onClick={() => {
              session.restoreRow(undoNotice.side, undoNotice.row, undoNotice.index);
              setUndoNotice(null);
            }}
          >
            <span>Undo</span>
          </button>
          <button type="button" aria-label="Dismiss" onClick={() => setUndoNotice(null)}>
            <Icon name="close" className="ui-icon--button" />
          </button>
        </div>
      )}
    </section>
  );
}
