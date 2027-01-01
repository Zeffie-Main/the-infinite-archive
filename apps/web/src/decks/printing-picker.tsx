import type { DeckPrintingOption, Finish, ImageStatus } from "@mtg-tool/shared";
import { type RefObject, useEffect, useRef, useState } from "react";
import { SetIcon } from "../cards/set-icon.js";
import { localImageSource } from "../image-source.js";
import { appendPrintingVariants, groupPrintingVariants } from "../printing-groups.js";
import { readPrintingLanguagePreference } from "../printing-language-preference.js";
import { finishLabel, formatMoney } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import { LowResMark } from "../shared/low-res-mark.js";
import { MissingPicture } from "../shared/missing-picture.js";
import { inUseThenOwned, useOwnedCounts } from "../shared/owned-counts.js";
import { filterPrintings, PrintingGrid } from "../shared/printing-grid.js";
import { readAssignablePrintingOptions, readDeckPrintingOptions } from "./deck-printing-options.js";
import { printingFinishKey } from "./printing-counts.js";
import "./printing-picker.css";

type PrintingLoad = "initial" | "initial-error" | "initial-ready" | "remaining" | "remaining-error" | "complete";

type PrintingCounts = { counts: Map<string, number>; unassigned: number };

function printingPickerOptions(
  options: DeckPrintingOption[],
  showOtherLanguages: boolean,
  currentPrintingId?: string,
  currentFinish?: Finish,
): DeckPrintingOption[] {
  if (showOtherLanguages) return options;
  const english = options.filter((option) => option.language === "en");
  const selected =
    options.find((option) => option.printingId === currentPrintingId && option.finish === currentFinish) ??
    options.find((option) => option.printingId === currentPrintingId);
  return selected && selected.language !== "en"
    ? [...english, ...options.filter((option) => option.printingId === selected.printingId)]
    : english;
}

function PrintingQuantityControl({
  quantity,
  busy,
  label,
  onSave,
}: {
  quantity: number | null;
  busy: boolean;
  label: string;
  onSave: (quantity: number) => void;
}) {
  const [draft, setDraft] = useState(String(quantity ?? ""));
  const [error, setError] = useState("");
  useEffect(() => {
    setDraft(String(quantity ?? ""));
    setError("");
  }, [quantity]);
  const parsedDraft = Number(draft);
  const validDraft =
    Boolean(draft.trim()) && Number.isSafeInteger(parsedDraft) && parsedDraft >= 0 && parsedDraft <= 10_000;
  const submit = (next: number) => {
    if (busy || quantity === null) return;
    if (!validDraft || next < 0 || next > 10_000) {
      setError("Enter a whole number from 0 to 10,000.");
      return;
    }
    setError("");
    if (next !== quantity) onSave(next);
  };
  const save = () => submit(parsedDraft);
  return (
    <div className="deck-printing-quantity">
      <button
        type="button"
        disabled={busy || quantity === null || (validDraft && parsedDraft === 0)}
        aria-label={`Decrease ${label} quantity`}
        aria-hidden={validDraft && parsedDraft === 0 ? true : undefined}
        style={{ visibility: validDraft && parsedDraft === 0 ? "hidden" : "visible" }}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => submit(parsedDraft - 1)}
      >
        <Icon name="minus" className="ui-icon--button" />
      </button>
      <input
        className="deck-printing-count"
        type="text"
        inputMode="numeric"
        aria-label={`${label} quantity`}
        aria-invalid={Boolean(error)}
        disabled={busy || quantity === null}
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            event.stopPropagation();
            setDraft(String(quantity ?? ""));
            setError("");
          }
        }}
      />
      <button
        type="button"
        disabled={busy || quantity === null || (validDraft && parsedDraft >= 10_000)}
        aria-label={`Increase ${label} quantity`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => submit(parsedDraft + 1)}
      >
        <Icon name="plus" className="ui-icon--button" />
      </button>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

/**
 * The body of the row's right-click "Change printing…" dialog. The card view
 * has its own printings grid.
 */
export function PrintingPicker({
  cardName,
  oracleId = "",
  currentPrintingId,
  currentFinish,
  counts,
  unassignedQuantity = 0,
  onSaveQuantity,
  readOptions,
  onChoose,
  anyPrinting,
  artFallback,
  onClose,
  closeRef,
  boxRef,
  dialogLabel = "Change printing",
}: {
  cardName: string;
  oracleId?: string;
  currentPrintingId?: string;
  currentFinish?: Finish;
  counts?: PrintingCounts;
  unassignedQuantity?: number;
  onSaveQuantity?: (
    changes: { option: DeckPrintingOption; quantity: number }[],
    current?: DeckPrintingOption,
  ) => Promise<string>;
  /** A non-Oracle data source (tokens) replaces both Oracle reads; the menu itself stays the same. */
  readOptions?: (signal: AbortSignal) => Promise<DeckPrintingOption[]>;
  /** Present for a one-choice menu (tokens): the option is applied immediately, not by quantity. */
  onChoose?: (option: DeckPrintingOption) => Promise<string>;
  /** A one-choice menu for a card that may also stay on no exact printing. */
  anyPrinting?: { current: boolean; onChoose: () => Promise<string> };
  /** A failed option image shows this text instead of the generic artwork placeholder. */
  artFallback?: string;
  closeRef: RefObject<(() => void) | null>;
  boxRef?: RefObject<HTMLElement | null>;
  dialogLabel?: string;
  onClose: () => void;
}) {
  const [showOtherLanguages] = useState(readPrintingLanguagePreference);
  const [options, setOptions] = useState<DeckPrintingOption[]>([]);
  const [query, setQuery] = useState("");
  const [load, setLoad] = useState<PrintingLoad>("initial");
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [message, setMessage] = useState("");
  const [draft, setDraft] = useState<Map<string, number>>(() => new Map());
  const [zoom, setZoom] = useState<{ source: string; status: ImageStatus | undefined } | null>(null);
  const savingRef = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const loading = load === "initial" || load === "remaining";

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    const initial = load === "initial";
    if (readOptions) {
      void readOptions(controller.signal)
        .then((loaded) => {
          if (controller.signal.aborted) return;
          setOptions(loaded);
          setLoad("complete");
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          setLoadError(`Could not load printings: ${(error as Error).message}`);
          setLoad(initial ? "initial-error" : "remaining-error");
        });
      return () => controller.abort();
    }
    if (!oracleId) return;
    const request = initial
      ? readDeckPrintingOptions(oracleId, currentPrintingId, currentFinish, controller.signal)
      : readAssignablePrintingOptions(
          `/api/cards/printings?oracleId=${encodeURIComponent(oracleId)}&scope=oracle`,
          controller.signal,
        );
    void request
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setOptions((current) => appendPrintingVariants(current, loaded));
        // The lightweight read never needs the broader read when other languages are off.
        setLoad(
          initial && showOtherLanguages && loaded.some((option) => option.language === "en")
            ? "initial-ready"
            : "complete",
        );
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLoadError(`Could not load printings: ${(error as Error).message}`);
        setLoad(initial ? "initial-error" : "remaining-error");
      });
    return () => controller.abort();
  }, [oracleId, currentPrintingId, currentFinish, load, loading, showOtherLanguages, readOptions]);

  const ownedCounts = useOwnedCounts(oracleId);
  const inUse = new Set<string>();
  if (currentPrintingId) inUse.add(currentPrintingId);
  for (const option of options) {
    if ((counts?.counts.get(printingFinishKey(option.printingId, option.finish)) ?? 0) > 0) {
      inUse.add(option.printingId);
    }
  }
  const groups = inUseThenOwned(
    groupPrintingVariants(
      filterPrintings(printingPickerOptions(options, showOtherLanguages, currentPrintingId, currentFinish), query),
    ),
    inUse,
    ownedCounts,
  );

  const resolvedFinish =
    currentFinish ??
    // With "any printing" offered, a missing finish means any finish, so none is marked as the current one.
    (anyPrinting
      ? undefined
      : (options.find((option) => option.printingId === currentPrintingId && option.finish === "nonfoil")?.finish ??
        options.find((option) => option.printingId === currentPrintingId)?.finish));
  const baseline = (option: DeckPrintingOption) => {
    const saved = counts?.counts.get(printingFinishKey(option.printingId, option.finish)) ?? 0;
    return option.printingId === currentPrintingId && option.finish === resolvedFinish
      ? Math.max(1, saved + unassignedQuantity)
      : saved;
  };
  const choose = (save?: () => Promise<string>) => {
    if (!save || choosing) return;
    setChoosing(true);
    setMessage(anyPrinting ? "Saving…" : "Saving deck change…");
    void save()
      .then((result) => {
        if (result) {
          setMessage(result);
          setChoosing(false);
        } else onClose();
      })
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : String(error));
        setChoosing(false);
      });
  };
  const requestClose = () => {
    if (zoom) {
      setZoom(null);
      return;
    }
    if (savingRef.current || choosing) return;
    if (onChoose || !onSaveQuantity) {
      onClose();
      return;
    }
    const saveQuantity = onSaveQuantity;
    const changes = options.flatMap((option) => {
      const value = draft.get(printingFinishKey(option.printingId, option.finish));
      return value !== undefined && value !== baseline(option) ? [{ option, quantity: value }] : [];
    });
    if (!changes.length) {
      onClose();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setMessage("Saving deck change…");
    void saveQuantity(
      changes,
      options.find((option) => option.printingId === currentPrintingId && option.finish === resolvedFinish),
    )
      .then((result) => {
        if (result.startsWith("Printing quantity updated.") || result === "Quantity is already saved.") onClose();
        else setMessage(result);
      })
      .catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)))
      .finally(() => {
        savingRef.current = false;
        setSaving(false);
      });
  };
  closeRef.current = requestClose;

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: pointer-only backdrop; Escape and the X already close the box.
    <div
      className="deck-printing-backdrop"
      // click, not mousedown: a quantity field being typed in blurs (committing its draft) between the two.
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <section ref={boxRef} className="deck-printing-sheet" role="dialog" aria-modal="true" aria-label={dialogLabel}>
        <header className="deck-printing-sheet-header">
          <strong>{cardName}</strong>
          <button
            type="button"
            className="deck-printing-close"
            aria-label="Close printing choices"
            onClick={requestClose}
          >
            <Icon name="close" className="ui-icon--button" />
          </button>
        </header>
        <div className="deck-printing-sheet-tools">
          <label>
            Filter sets and printings
            <input
              ref={searchRef}
              data-dialog-initial-focus
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
              }}
              placeholder="Set, number, language, finish"
            />
          </label>
          {anyPrinting && (
            <button
              type="button"
              className="deck-printing-choose"
              aria-pressed={anyPrinting.current}
              disabled={choosing || anyPrinting.current}
              onClick={() => choose(anyPrinting.onChoose)}
            >
              {anyPrinting.current ? "Current: any printing" : "Any printing"}
            </button>
          )}
        </div>
        {message && (
          <p className="deck-preview-message" role="status">
            {message}
          </p>
        )}
        <PrintingGrid
          className="deck-printing-sheet-list"
          groups={groups}
          query={query}
          currentPrintingId={currentPrintingId}
          paged={!readOptions}
          smallPictures
          onNeedMore={load === "initial-ready" ? () => setLoad("remaining") : undefined}
          empty={load === "complete" && groups.length === 0 && <p>No eligible printings match this filter.</p>}
          renderTile={(group, picture, failed) => {
            const first = group.variants[0]!;
            return (
              <article className="deck-printing-sheet-card" data-printing-id={first.printingId}>
                <div className="deck-printing-sheet-art">
                  {picture ? (
                    <button
                      type="button"
                      className="deck-printing-art-button"
                      aria-label={`Zoom ${first.canonicalName} ${first.setCode.toUpperCase()} ${first.collectorNumber} art`}
                      onClick={() =>
                        setZoom({
                          source: localImageSource(first.printingId, picture.image.faceIndex, "normal"),
                          status: picture.image.status,
                        })
                      }
                    >
                      {picture.img}
                    </button>
                  ) : artFallback ? (
                    <span className="deck-printing-art-fallback">{artFallback}</span>
                  ) : (
                    <span role="img" aria-label="Artwork unavailable">
                      <MissingPicture reason={failed ? "not-downloaded" : "none"} />
                    </span>
                  )}
                  <span className="deck-printing-collector">#{first.collectorNumber}</span>
                </div>
                <div className="deck-printing-sheet-detail">
                  <h3>
                    <SetIcon setCode={first.setCode} />
                    {first.flavorName ? `${first.flavorName} · ` : ""}
                    {first.setName ?? first.setCode.toUpperCase()} · {first.setCode.toUpperCase()}
                  </h3>
                  <div className="deck-printing-sheet-finishes">
                    {group.variants.map((option) => {
                      const label = finishLabel(option.finish);
                      const price = option.comparisonPrice as { state?: string; amount?: unknown } | undefined;
                      const key = printingFinishKey(option.printingId, option.finish);
                      const quantity = counts ? (draft.get(key) ?? baseline(option)) : null;
                      const current = option.printingId === currentPrintingId && option.finish === resolvedFinish;
                      const ownedCopies = (ownedCounts ?? []).reduce(
                        (total, row) =>
                          row.printingId === option.printingId && row.finish === option.finish
                            ? total + row.quantity
                            : total,
                        0,
                      );
                      return (
                        <div className="deck-printing-sheet-finish" key={`${option.printingId}:${option.finish}`}>
                          <strong>{label}</strong>
                          {onChoose ? (
                            <button
                              type="button"
                              className="deck-printing-choose"
                              aria-label={`${current ? "Current" : "Choose"} ${first.setCode.toUpperCase()} ${first.collectorNumber} ${label}`}
                              aria-pressed={current}
                              disabled={choosing || current}
                              onClick={() => choose(onChoose && (() => onChoose(option)))}
                            >
                              {current ? "Current printing" : "Choose this printing"}
                            </button>
                          ) : (
                            <PrintingQuantityControl
                              quantity={quantity}
                              busy={saving}
                              label={`${label} ${first.setCode.toUpperCase()} ${first.collectorNumber}`}
                              onSave={(next) => setDraft((current) => new Map(current).set(key, next))}
                            />
                          )}
                          <span className="deck-printing-price">
                            {price?.state === "known" && typeof price.amount === "string"
                              ? formatMoney(price.amount, "USD")
                              : ""}
                          </span>
                          {ownedCopies > 0 && (
                            <span className="deck-printing-owned">Owned {ownedCopies.toLocaleString()}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </article>
            );
          }}
        >
          {loading && <p role="status">Loading local printings…</p>}
          {loadError && (
            <div className="deck-printing-sheet-load-error">
              <p role="status">{loadError}</p>
              <button
                type="button"
                onClick={() => {
                  searchRef.current?.focus();
                  setLoadError("");
                  setLoad(load === "initial-error" ? "initial" : "remaining");
                }}
              >
                Retry
              </button>
            </div>
          )}
        </PrintingGrid>
        {zoom && (
          <div className="deck-printing-zoom">
            <button type="button" autoFocus aria-label="Close art zoom" onClick={() => setZoom(null)} />
            <span className="deck-printing-zoom-card">
              <img src={zoom.source} alt="" />
              <LowResMark status={zoom.status} />
            </span>
          </div>
        )}
      </section>
    </div>
  );
}
