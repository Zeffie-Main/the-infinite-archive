import {
  collectionConditionSchema,
  collectionLanguageSchema,
  type DeckPrintingOption,
  deckPrintingOptionsResponseSchema,
  type Finish,
  type NamedCollectionLotCorrectionResponse,
  namedCollectionLotCorrectionResponseSchema,
} from "@mtg-tool/shared";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { assignablePrintingOptions } from "../decks/deck-printing-options.js";
import { localImageSource } from "../image-source.js";
import { groupPrintingVariants, requestedOrPreferredFinish } from "../printing-groups.js";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { FinishOverlay } from "../shared/finish-overlay.js";
import { finishLabel, formatCondition, formatMoney, languageName } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import { LowResMark } from "../shared/low-res-mark.js";
import { MissingPicture } from "../shared/missing-picture.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import { inUseThenOwned, useOwnedCounts } from "../shared/owned-counts.js";
import { PrintingGrid } from "../shared/printing-grid.js";
import { SearchFilterPills, SearchFilterRow } from "../shared/search-filter-panel.js";
import type { CollectionItem } from "../shared/types.js";
import "../cards/card-view.css";
import "./collection-lot-correction-dialog.css";

type Step = { kind: "loading" } | { kind: "ready" } | { kind: "error"; message: string };

function printingPrice(variant: DeckPrintingOption | undefined): string {
  const price = variant?.comparisonPrice as { state?: string; amount?: unknown } | undefined;
  return price?.state === "known" && typeof price.amount === "string" ? formatMoney(price.amount, "USD") : "";
}

/**
 * Edits one binder lot's exact printing and finish. It uses the same printing
 * browser data and shop-window list presentation as the deck printing picker,
 * adds an explicit finish choice for the chosen printing, and saves once.
 */
export function CollectionLotCorrectionDialog({
  collectionId,
  item,
  expectedActiveSnapshotId,
  writeToken,
  trigger,
  onClose,
  onSaved,
}: {
  collectionId: string;
  item: CollectionItem;
  expectedActiveSnapshotId: string;
  writeToken: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onSaved: (result: NamedCollectionLotCorrectionResponse) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const changePrinting = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const titleId = useId();
  const fieldId = useId();
  const printingsListId = useId();
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [options, setOptions] = useState<DeckPrintingOption[]>([]);
  const [query, setQuery] = useState("");
  const [listOpen, setListOpen] = useState(false);
  const [failedPicture, setFailedPicture] = useState("");
  const [printingId, setPrintingId] = useState(item.printingId ?? "");
  const [finish, setFinish] = useState<Finish | null>(item.finish ?? null);
  const [quantity, setQuantity] = useState(String(item.quantity));
  const [condition, setCondition] = useState(item.condition);
  const [language, setLanguage] = useState(item.language ?? "");
  const [price, setPrice] = useState(item.purchasePriceAmount ?? "");
  const [proxy, setProxy] = useState(item.proxy === true);
  const [signed, setSigned] = useState(item.signed === true);
  const [altered, setAltered] = useState(item.altered === true);
  const [misprint, setMisprint] = useState(item.misprint === true);
  const [pending, setPending] = useState(false);
  const [saveError, setSaveError] = useState("");
  const backdrop = useBackdropDismiss(() => {
    if (!saving.current) onClose();
  }, !pending);
  const correctionPath = `/api/collection/named/collections/${encodeURIComponent(collectionId)}/lots/${encodeURIComponent(item.lotId)}/correction`;
  const close = () => {
    if (!saving.current) onClose();
  };

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const restore = lockPageScroll();
    element.showModal();
    return () => {
      request.current?.abort();
      element.close();
      restore();
      // The Edit button lives inside the still-open collection preview dialog,
      // so focus returns to it even while that parent dialog remains modal.
      window.requestAnimationFrame(() => {
        if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      });
    };
  }, [trigger]);

  const loadOptions = useCallback(() => {
    if (!item.oracleId) {
      setStep({ kind: "error", message: "This card has no Oracle identity, so its printing cannot be changed." });
      return;
    }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStep({ kind: "loading" });
    readApiJson<unknown>(`/api/cards/printings?oracleId=${encodeURIComponent(item.oracleId)}&scope=oracle`, {
      signal: controller.signal,
    })
      .then((body) => {
        if (controller.signal.aborted) return;
        const result = parseWire(deckPrintingOptionsResponseSchema, body);
        const choices = assignablePrintingOptions(result.variants, item.printingId);
        setOptions(choices);
        // Save always sends the selection, so only the user may pick another printing or finish.
        const available = choices.some(
          (option) => option.printingId === item.printingId && option.finish === item.finish,
        );
        if (!available) setPrintingId("");
        setListOpen(!available);
        setStep({ kind: "ready" });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setStep({ kind: "error", message: `Could not load printings: ${(error as Error).message}` });
      });
  }, [item.finish, item.oracleId, item.printingId]);

  useEffect(() => {
    loadOptions();
    return () => request.current?.abort();
  }, [loadOptions]);

  useEffect(() => {
    if (step.kind !== "ready") cancel.current?.focus();
    else if (listOpen) filter.current?.focus();
  }, [listOpen, step.kind]);

  const ownedCounts = useOwnedCounts(item.oracleId);
  const printings = useMemo(() => groupPrintingVariants(options), [options]);
  const visible = inUseThenOwned(
    printings.filter((printing) => {
      const first = printing.variants[0]!;
      return `${first.setCode} ${first.collectorNumber} ${first.language} ${first.setName ?? ""}`
        .toLocaleLowerCase("en-US")
        .includes(query.trim().toLocaleLowerCase("en-US"));
    }),
    new Set(item.printingId ? [item.printingId] : []),
    ownedCounts,
  );
  const selected = printings.find((printing) => printing.printingId === printingId);
  const selectedFirst = selected?.variants[0];
  const selectedVariant = selected?.variants.find((variant) => variant.finish === finish) ?? selectedFirst;
  const selectedPicture = selectedFirst?.images?.find(
    (image) => image.normalUri.state === "known" || image.smallUri?.state === "known",
  );
  const pictureSource =
    selected && selectedPicture
      ? localImageSource(
          selected.printingId,
          selectedPicture.faceIndex,
          selectedPicture.normalUri.state === "known" ? "normal" : "small",
        )
      : "";
  const currentPrice = printingPrice(selectedVariant);
  const finishes = selected?.variants.map((variant) => variant.finish) ?? [];
  const choosePrinting = (next: string) => {
    setPrintingId(next);
    setSaveError("");
    const available = printings
      .find((printing) => printing.printingId === next)
      ?.variants.map((variant) => variant.finish);
    setFinish((current) => (current && available?.includes(current) ? current : (available?.[0] ?? null)));
  };
  const adjustQuantity = (delta: number) => {
    const current = /^\d+$/u.test(quantity.trim()) ? Number(quantity) : 1;
    setQuantity(String(Math.max(1, current + delta)));
  };
  const save = async () => {
    if (saving.current || pending || !selected || !finish || !writeToken) return;
    const quantityValue = Number(quantity);
    if (!/^\d+$/u.test(quantity.trim()) || quantityValue < 1) {
      setSaveError("Quantity must be a whole number of at least 1.");
      return;
    }
    // Only edited attributes are sent; the lot keeps every other value.
    const priceText = price.trim();
    const priceChanged = priceText !== (item.purchasePriceAmount ?? "");
    const edits = {
      ...(quantityValue === item.quantity ? {} : { quantity: quantityValue }),
      ...(condition === item.condition ? {} : { condition }),
      ...(language === (item.language ?? "") || !language ? {} : { language }),
      ...(!priceChanged
        ? {}
        : {
            purchasePrice: priceText ? { amount: priceText, currency: item.purchasePriceCurrency ?? "USD" } : null,
          }),
      ...(proxy === (item.proxy === true) ? {} : { proxy }),
      ...(signed === (item.signed === true) ? {} : { signed }),
      ...(altered === (item.altered === true) ? {} : { altered }),
      ...(misprint === (item.misprint === true) ? {} : { misprint }),
    };
    saving.current = true;
    // Save is about to be disabled; focus must stay in this dialog so its Escape handling still applies.
    cancel.current?.focus();
    setPending(true);
    setSaveError("");
    try {
      const result = parseWire(
        namedCollectionLotCorrectionResponseSchema,
        await writeApiJson<unknown>(correctionPath, {
          method: "POST",
          body: { printingId: selected.printingId, finish, expectedActiveSnapshotId, ...edits },
          writeToken,
        }),
      );
      if (result.collectionId !== collectionId || result.replacedLotId !== item.lotId) {
        throw new Error("The saved correction did not match this binder card. Refresh the collection.");
      }
      saving.current = false;
      onSaved(result);
    } catch (error) {
      saving.current = false;
      setSaveError((error as Error).message || "The correction could not be saved.");
    } finally {
      setPending(false);
    }
  };

  const quantityId = `${fieldId}-quantity`;
  const conditionId = `${fieldId}-condition`;
  const languageId = `${fieldId}-language`;
  const priceId = `${fieldId}-price`;

  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog collection-lot-correction"
      aria-labelledby={titleId}
      aria-busy={pending || step.kind === "loading"}
      onCancel={(event) => {
        event.preventDefault();
        // React bubbles cancel to the card preview behind this dialog.
        event.stopPropagation();
        close();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          // A repeated Escape closes a dialog natively even when cancel is prevented.
          if (saving.current) event.preventDefault();
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") event.stopPropagation();
        containFocus(event.currentTarget, event);
      }}
    >
      <header className="collection-retirement-dialog-head collection-lot-correction-head">
        <p id={titleId} className="collection-lot-correction-eyebrow">
          Edit card
        </p>
        <h2>{item.cardName}</h2>
      </header>
      <div className="collection-retirement-dialog-body">
        <div className="collection-lot-correction-layout">
          <div className="collection-lot-correction-columns">
            <aside className="collection-lot-correction-preview">
              <div className="card-view-art collection-lot-correction-art">
                {pictureSource && pictureSource !== failedPicture ? (
                  <img
                    key={pictureSource}
                    src={pictureSource}
                    alt={`${item.cardName} card image`}
                    onError={() => setFailedPicture(pictureSource)}
                  />
                ) : (
                  <span className="card-view-no-picture">{pictureSource ? "Picture unavailable" : "No picture"}</span>
                )}
                {pictureSource && pictureSource !== failedPicture && <FinishOverlay finish={finish} />}
                {pictureSource && pictureSource !== failedPicture && <LowResMark status={selectedPicture?.status} />}
              </div>
              {(selectedFirst || currentPrice) && (
                <div className="collection-lot-correction-print-line">
                  {selectedFirst && (
                    <p className="collection-lot-correction-print-meta">
                      {selectedFirst.setCode.toLocaleUpperCase("en-US")} #{selectedFirst.collectorNumber}
                    </p>
                  )}
                  {currentPrice && <p className="collection-lot-correction-current-price">{currentPrice}</p>}
                </div>
              )}
            </aside>
            <div className="collection-lot-correction-controls">
              {step.kind === "loading" && <p role="status">Loading local printings…</p>}
              {step.kind === "error" && (
                <p className="collection-retirement-dialog-error" role="alert">
                  {step.message}
                </p>
              )}
              {step.kind === "ready" && (
                <>
                  <button
                    ref={changePrinting}
                    type="button"
                    className="secondary-button collection-lot-correction-printing"
                    aria-expanded={listOpen}
                    aria-controls={printingsListId}
                    disabled={pending}
                    onClick={() => setListOpen((open) => !open)}
                  >
                    <span className="collection-lot-correction-printing-value">
                      {selectedFirst
                        ? `${selectedFirst.setCode.toLocaleUpperCase("en-US")} #${selectedFirst.collectorNumber} · ${languageName(selectedFirst.language)}`
                        : "No printing chosen"}
                    </span>
                    <span className="collection-lot-correction-printing-change">
                      {listOpen ? "Close list" : "Change printing"}
                    </span>
                  </button>
                  {!selected && (
                    <p role="status">
                      {item.printingId
                        ? "This copy's printing and finish are not in the list. Choose a printing to save."
                        : "This copy has no printing. Choose a printing to save."}
                    </p>
                  )}
                  <div id={printingsListId}>
                    {listOpen && (
                      <>
                        <label className="deck-printing-picker-filter">
                          Filter sets and printings
                          <input
                            ref={filter}
                            type="search"
                            value={query}
                            onChange={(event) => setQuery(event.currentTarget.value)}
                            placeholder="Set, number, language"
                          />
                        </label>
                        <PrintingGrid
                          className="card-view-grid collection-lot-correction-grid"
                          groups={visible}
                          query={query}
                          currentPrintingId={printingId}
                          revealCurrent
                          empty={visible.length === 0 && <p>No printings of this card match the filter.</p>}
                          renderTile={(group, tilePicture, failed) => {
                            const option = group.variants[0]!;
                            const chosen = group.printingId === printingId;
                            const current = group.printingId === item.printingId;
                            const copiesHere = (ownedCounts ?? []).reduce(
                              (total, row) => (row.printingId === group.printingId ? total + row.quantity : total),
                              0,
                            );
                            const priced =
                              group.variants.find(
                                (variant) =>
                                  variant.finish === (chosen ? finish : requestedOrPreferredFinish(group.variants)),
                              ) ?? option;
                            const price = printingPrice(priced);
                            return (
                              <div className="card-view-tile">
                                <button
                                  type="button"
                                  aria-pressed={chosen}
                                  aria-label={`${option.setName ?? option.setCode.toLocaleUpperCase("en-US")} #${option.collectorNumber}, ${languageName(option.language)}${copiesHere ? `, ${copiesHere.toLocaleString()} owned` : ""}`}
                                  disabled={pending}
                                  onClick={() => choosePrinting(group.printingId)}
                                >
                                  {tilePicture?.img ??
                                    (failed ? (
                                      <span
                                        className="card-view-no-picture"
                                        role="img"
                                        aria-label={`${option.canonicalName} image unavailable; not cached locally`}
                                      >
                                        <MissingPicture reason="not-downloaded" />
                                      </span>
                                    ) : (
                                      <span className="card-view-no-picture">No picture</span>
                                    ))}
                                  {copiesHere > 0 && (
                                    <span className="card-view-chip">{copiesHere.toLocaleString()}</span>
                                  )}
                                </button>
                                <span className="card-view-caption">
                                  <b>{option.setCode.toLocaleUpperCase("en-US")}</b>
                                  <span>#{option.collectorNumber}</span>
                                  {option.language !== "en" && <span>{languageName(option.language)}</span>}
                                  {current && <span className="collection-lot-correction-current-mark">Current</span>}
                                  {price && <em>{price}</em>}
                                </span>
                              </div>
                            );
                          }}
                        />
                      </>
                    )}
                  </div>
                  {selected && (
                    <SearchFilterRow label="Finish">
                      <SearchFilterPills label="Finish">
                        {finishes.map((option) => (
                          <button
                            type="button"
                            key={option}
                            aria-pressed={option === finish}
                            disabled={pending}
                            onClick={() => {
                              setFinish(option);
                              setSaveError("");
                            }}
                          >
                            {finishLabel(option)}
                          </button>
                        ))}
                      </SearchFilterPills>
                    </SearchFilterRow>
                  )}
                  <SearchFilterRow label="Quantity" htmlFor={quantityId}>
                    <div className="collection-lot-correction-quantity">
                      <button type="button" aria-label="Decrease" disabled={pending} onClick={() => adjustQuantity(-1)}>
                        <Icon name="minus" className="ui-icon--button" />
                      </button>
                      <input
                        id={quantityId}
                        type="number"
                        min={1}
                        step={1}
                        value={quantity}
                        disabled={pending}
                        onChange={(event) => setQuantity(event.currentTarget.value)}
                      />
                      <button type="button" aria-label="Increase" disabled={pending} onClick={() => adjustQuantity(1)}>
                        <Icon name="plus" className="ui-icon--button" />
                      </button>
                    </div>
                  </SearchFilterRow>
                  <SearchFilterRow label="Condition" htmlFor={conditionId}>
                    <select
                      id={conditionId}
                      value={condition}
                      disabled={pending}
                      onChange={(event) => setCondition(event.currentTarget.value)}
                    >
                      {[...new Set([item.condition, ...collectionConditionSchema.options])].map((option) => (
                        <option key={option} value={option}>
                          {formatCondition(option)}
                        </option>
                      ))}
                    </select>
                  </SearchFilterRow>
                  <SearchFilterRow label="Language" htmlFor={languageId}>
                    <select
                      id={languageId}
                      value={language}
                      disabled={pending}
                      onChange={(event) => setLanguage(event.currentTarget.value)}
                    >
                      {[...new Set([item.language ?? "", ...collectionLanguageSchema.options])].map((option) => (
                        <option key={option} value={option}>
                          {option ? languageName(option) : "Unknown"}
                        </option>
                      ))}
                    </select>
                  </SearchFilterRow>
                  <SearchFilterRow label={`Purchase price (${item.purchasePriceCurrency ?? "USD"})`} htmlFor={priceId}>
                    <input
                      id={priceId}
                      type="text"
                      inputMode="decimal"
                      value={price}
                      disabled={pending}
                      onChange={(event) => setPrice(event.currentTarget.value)}
                    />
                  </SearchFilterRow>
                  <SearchFilterRow label="Marks">
                    <div className="collection-lot-correction-marks">
                      <label>
                        <input
                          type="checkbox"
                          checked={proxy}
                          disabled={pending}
                          onChange={(event) => setProxy(event.currentTarget.checked)}
                        />
                        Proxy
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={signed}
                          disabled={pending}
                          onChange={(event) => setSigned(event.currentTarget.checked)}
                        />
                        Signed
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={altered}
                          disabled={pending}
                          onChange={(event) => setAltered(event.currentTarget.checked)}
                        />
                        Altered
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={misprint}
                          disabled={pending}
                          onChange={(event) => setMisprint(event.currentTarget.checked)}
                        />
                        Misprint
                      </label>
                    </div>
                  </SearchFilterRow>
                  {saveError && (
                    <p className="collection-retirement-dialog-error" role="alert">
                      {saveError}
                    </p>
                  )}
                  {pending && <p role="status">Saving correction…</p>}
                </>
              )}
            </div>
          </div>
        </div>
      </div>
      <div className="collection-retirement-dialog-actions">
        <button type="button" className="secondary-button" ref={cancel} aria-disabled={pending} onClick={close}>
          Cancel
        </button>
        {step.kind === "error" && (
          <button type="button" onClick={loadOptions}>
            Retry
          </button>
        )}
        {step.kind === "ready" && (
          <button
            type="button"
            className="primary-button"
            disabled={!writeToken || pending || !selected || !finish}
            onClick={() => void save()}
          >
            Save
          </button>
        )}
      </div>
    </dialog>
  );
}
