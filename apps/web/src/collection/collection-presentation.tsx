import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";
import { type NamedCollectionLotCorrectionResponse } from "@mtg-tool/shared";
import { currentCollectionPriceAmount } from "../collection-price.js";
import { cardImageSource } from "../image-source.js";
import { FinishOverlay } from "../shared/finish-overlay.js";
import { finishEffectClass, finishLabel, formatCondition, formatMoney, languageName } from "../shared/formatting.js";
import { SetIcon } from "../cards/set-icon.js";
import { CardView } from "../cards/card-view.js";
import { MissingPicture } from "../shared/missing-picture.js";
import type { CollectionItem, CollectionView } from "../shared/types.js";
import { AddToDeckAction } from "../decks/add-to-deck.js";
import { CollectionLotCorrectionDialog } from "./collection-lot-correction-dialog.js";

export function CollectionCard({
  item,
  view,
  writeToken,
  onPreview,
  onOpenMenu,
  selection,
}: {
  item: CollectionItem;
  view: CollectionView;
  writeToken: string;
  onPreview: (trigger?: HTMLElement) => void;
  /** Opens the card's own menu; `trigger` takes focus back when it closes. */
  onOpenMenu?: (trigger: HTMLElement, x: number, y: number) => void;
  /** Select mode: one click anywhere on the tile/row picks it instead of opening the card. */
  selection?: { selected: boolean; onToggle: (shiftKey: boolean) => void };
}) {
  const [failed, setFailed] = useState(false);
  const shownName = item.displayName ?? item.cardName;
  const group = item.group;
  const severalLots = group !== undefined && group.lots > 1;
  const versions = group?.versions ?? 1;
  const shownQuantity = group ? group.quantity : item.quantity;
  const openMenuFromKeyboard = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!onOpenMenu || (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey))) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const inset = 12 * (event.currentTarget.currentCSSZoom ?? 1);
    onOpenMenu(event.currentTarget, rect.left + inset, rect.top + inset);
  };
  return (
    <article
      className={`collection-card collection-card--${view} browse-tile browse-tile--${view}${versions > 1 ? " collection-card--pile" : ""}${selection ? " collection-card--selecting" : ""}${selection?.selected ? " collection-card--selected" : ""}`}
      data-lot-id={item.lotId}
      onClickCapture={(event) => {
        if (!selection) return;
        if ((event.target as Element).closest?.('input[type="checkbox"]')) return;
        event.preventDefault();
        event.stopPropagation();
        selection.onToggle(event.shiftKey);
      }}
      onKeyDown={(event) => {
        if (!selection || event.key !== " ") return;
        if ((event.target as Element).closest?.('input[type="checkbox"]')) return;
        event.preventDefault();
        event.stopPropagation();
        selection.onToggle(event.shiftKey);
      }}
      onContextMenu={(event) => {
        // Add to deck opens its panel in a portal, whose events also arrive here.
        if (!onOpenMenu || !event.currentTarget.contains(event.target as Node)) return;
        const trigger = event.currentTarget.querySelector<HTMLElement>(".browse-tile-image");
        if (!trigger) return;
        event.preventDefault();
        event.stopPropagation();
        onOpenMenu(trigger, event.clientX, event.clientY);
      }}
    >
      {selection && (
        <input
          type="checkbox"
          className="build-select-box collection-select-box"
          aria-label={`Select ${shownName}`}
          checked={selection.selected}
          onChange={(event) =>
            selection.onToggle((event.nativeEvent as MouseEvent & { shiftKey?: boolean }).shiftKey === true)
          }
        />
      )}
      {item.imageUri && !failed ? (
        <button
          type="button"
          className={`collection-card-image browse-tile-image ${finishEffectClass(item.finish ?? null)}`}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onPreview(event.currentTarget);
          }}
          onKeyDown={openMenuFromKeyboard}
          aria-label={`View ${shownName} image`}
        >
          <img
            src={cardImageSource(item, view === "grid" ? "normal" : undefined)}
            alt={`${shownName} card image`}
            loading="lazy"
            onError={() => setFailed(true)}
          />
          <FinishOverlay finish={item.finish} />
        </button>
      ) : (
        <button
          type="button"
          className="collection-card-placeholder browse-tile-image"
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onPreview(event.currentTarget);
          }}
          onKeyDown={openMenuFromKeyboard}
          aria-label={
            failed
              ? `${shownName} picture not downloaded. Scryfall can't be reached right now.`
              : `View ${shownName} printing details`
          }
          title={failed ? "Picture not downloaded. Scryfall can't be reached right now." : undefined}
        >
          {failed ? <MissingPicture reason="not-downloaded" /> : (item.setCode?.slice(0, 3).toUpperCase() ?? "MTG")}
        </button>
      )}
      <div className="collection-card-copy browse-tile-copy">
        <h3>
          <SetIcon setCode={item.setCode} rarity={item.rarity} />
          {shownName}
        </h3>
        {versions > 1 && (
          <span className="card-directory-versions">
            <span className="tag card-version-tag">{versions.toLocaleString()} versions</span>
          </span>
        )}
        {item.displayName && <small className="secondary-card-name">{item.cardName}</small>}
        <p>
          {item.setName
            ? `${item.setName} (${item.setCode?.toUpperCase()})`
            : (item.setCode?.toUpperCase() ?? "Set unknown")}
        </p>
        {/* One copy's language, condition and price paid would read as true for every copy. */}
        {!severalLots && view === "list" ? (
          <dl className="collection-card-details">
            <div>
              <dt>Collector</dt>
              <dd>{item.collectorNumber ? `#${item.collectorNumber}` : "Unknown"}</dd>
            </div>
            <div>
              <dt>Printing</dt>
              <dd>{item.finish ? finishLabel(item.finish) : "Unknown"}</dd>
            </div>
            <div>
              <dt>Language</dt>
              <dd>{item.language ? languageName(item.language) : "Unknown"}</dd>
            </div>
            <div>
              <dt>Condition</dt>
              <dd>{formatCondition(item.condition)}</dd>
            </div>
            <div>
              <dt>Purchase price</dt>
              <dd>
                {item.purchasePriceAmount
                  ? formatMoney(item.purchasePriceAmount, item.purchasePriceCurrency ?? "USD")
                  : "Unknown"}
              </dd>
            </div>
          </dl>
        ) : (
          <span>
            {[
              item.collectorNumber ? `#${item.collectorNumber}` : "Number unknown",
              item.finish ? finishLabel(item.finish) : "Finish unknown",
              ...(severalLots
                ? []
                : [item.language ? languageName(item.language) : "Language unknown", formatCondition(item.condition)]),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )}
        {!selection && (
          <AddToDeckAction
            compact
            writeToken={writeToken}
            card={{ cardName: item.cardName, printingId: item.printingId, finish: item.finish }}
          />
        )}
      </div>
      <div className="collection-card-footer">
        <strong
          className={`collection-current-price collection-current-price--${item.comparisonPrice?.state ?? "missing"}`}
        >
          {currentCollectionPriceAmount(item.comparisonPrice)}
        </strong>
        <strong className="collection-quantity">×{shownQuantity.toLocaleString()}</strong>
      </div>
    </article>
  );
}

export function CollectionImagePreview({
  items,
  initialIndex,
  onClose,
  onNavigate,
  writeToken,
  collectionId,
  expectedActiveSnapshotId,
  onCorrected,
}: {
  items: CollectionItem[];
  initialIndex: number;
  onClose: () => void;
  onNavigate: (lotId: string) => void;
  writeToken: string;
  /** Present for a scoped binder, which is the only surface that can correct a lot. */
  collectionId?: string;
  expectedActiveSnapshotId?: string | null;
  onCorrected?: (result: NamedCollectionLotCorrectionResponse) => void;
}) {
  const [index, setIndex] = useState(initialIndex);
  const [correcting, setCorrecting] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  useEffect(() => setIndex(initialIndex), [initialIndex]);
  const item = items[index] ?? items[0]!;
  const canEdit = Boolean(collectionId && expectedActiveSnapshotId && onCorrected);
  const move = (offset: number) => {
    if (correcting) return;
    const next = (index + offset + items.length) % items.length;
    const nextItem = items[next];
    if (!nextItem) return;
    setIndex(next);
    onNavigate(nextItem.lotId);
  };
  const purchasePrice = item.purchasePriceAmount
    ? formatMoney(item.purchasePriceAmount, item.purchasePriceCurrency ?? "USD")
    : null;
  return (
    <>
      <CardView
        oracleId={item.oracleId}
        printingId={item.printingId}
        onPrevious={items.length > 1 ? () => move(-1) : undefined}
        onNext={items.length > 1 ? () => move(1) : undefined}
        onShowPrinting={() => {}}
        onClose={onClose}
        actions={({ refusal }) => (
          <div className="card-view-action-row">
            <AddToDeckAction
              key={item.lotId}
              writeToken={writeToken}
              hideWishlist
              card={{ cardName: item.cardName, printingId: item.printingId, finish: item.finish }}
              refusal={refusal}
            />
            {canEdit && (
              <button
                ref={editButton}
                type="button"
                className="secondary-button"
                disabled={!writeToken}
                onClick={() => setCorrecting(true)}
              >
                Edit copy
              </button>
            )}
          </div>
        )}
        lot={{
          finish: item.finish ?? null,
          price: item.comparisonPrice?.state === "known" ? currentCollectionPriceAmount(item.comparisonPrice) : "",
          language: item.language,
          displayName: item.displayName,
          cardName: item.cardName,
          setCode: item.setCode,
          setName: item.setName,
          collectorNumber: item.collectorNumber,
          rarity: item.rarity,
          imageSource: cardImageSource(item),
          facts: (
            <p className="card-view-lot">
              <span>
                {item.quantity.toLocaleString()} {item.quantity === 1 ? "copy" : "copies"} ·{" "}
                {formatCondition(item.condition)}
              </span>
              {purchasePrice !== null && <span>Paid {purchasePrice}</span>}
            </p>
          ),
        }}
      />
      {correcting && collectionId && expectedActiveSnapshotId && onCorrected ? (
        <CollectionLotCorrectionDialog
          key={item.lotId}
          collectionId={collectionId}
          item={item}
          expectedActiveSnapshotId={expectedActiveSnapshotId}
          writeToken={writeToken}
          trigger={editButton.current}
          onClose={() => setCorrecting(false)}
          onSaved={(result) => {
            setCorrecting(false);
            onCorrected(result);
          }}
        />
      ) : null}
    </>
  );
}
