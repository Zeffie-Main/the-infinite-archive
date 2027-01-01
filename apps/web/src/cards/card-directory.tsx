import { paperRefusal } from "@mtg-tool/shared";
import { useRef, useState } from "react";
import { cardImageSource } from "../image-source.js";
import { languageName } from "../shared/formatting.js";
import { AddToDeckAction, type AddToDeckActionHandle } from "../decks/add-to-deck.js";
import { CardVersionTags } from "../shared/card-version-tags.js";
import { SetIcon } from "./set-icon.js";
import { MissingPicture } from "../shared/missing-picture.js";
import type { CardDirectoryItem, CardDirectoryView, Printing } from "../shared/types.js";

export function cardDirectoryItemForPrinting(printing: Printing): {
  card: CardDirectoryItem;
  detail: string;
} | null {
  const variant = printing.variants[0];
  if (!variant) return null;
  const image = variant.images.find((item) => item.smallUri.state === "known");
  return {
    card: {
      oracleId: variant.canonicalName,
      canonicalName: variant.printedName,
      matchedName: variant.printedName,
      matchKind: "printed",
      printingId: variant.printingId,
      imageUri: image && image.smallUri.state === "known" ? image.smallUri.value : undefined,
      imageFace: image?.faceIndex,
      imageSize: "small",
      setCode: variant.setCode,
      rarity: variant.rarity.state === "known" ? variant.rarity.value : undefined,
    },
    detail: `${variant.setCode.toUpperCase()} #${variant.collectorNumber}${
      variant.language === "en" ? "" : ` · ${languageName(variant.language)}`
    }`,
  };
}

export function CardDirectoryTile({
  card,
  view,
  sort,
  detail,
  anyPrinting,
  onChoose,
  writeToken,
  onAddToBinder,
}: {
  card: CardDirectoryItem;
  view: CardDirectoryView;
  sort: "name" | "rarity" | "price";
  detail?: string;
  anyPrinting?: boolean;
  onChoose: () => void;
  writeToken: string;
  onAddToBinder?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const addToDeck = useRef<AddToDeckActionHandle>(null);
  return (
    <article
      className={`card-directory-option browse-tile browse-tile--${view}`}
      onContextMenu={
        writeToken
          ? (event) => {
              event.preventDefault();
              addToDeck.current?.openAt(event.clientX, event.clientY);
            }
          : undefined
      }
    >
      <button
        type="button"
        className="card-directory-select browse-tile-image"
        onClick={onChoose}
        aria-label={`Open ${card.canonicalName} card details`}
      >
        <span className="card-directory-image">
          {card.imageUri && !failed ? (
            <img
              src={cardImageSource(card, view === "grid" ? "normal" : undefined)}
              alt=""
              loading="lazy"
              onError={() => setFailed(true)}
            />
          ) : card.imageUri ? (
            <span role="img" aria-label={`${card.canonicalName} image unavailable; not cached locally`}>
              <MissingPicture reason="not-downloaded" />
            </span>
          ) : (
            <MissingPicture reason="none" />
          )}
        </span>
      </button>
      <div className="card-directory-copy browse-tile-copy">
        <h3>
          {sort === "rarity" && <SetIcon setCode={card.setCode} rarity={card.rarity} />}
          {card.canonicalName}
        </h3>
        {writeToken && (
          <AddToDeckAction
            ref={addToDeck}
            compact
            writeToken={writeToken}
            card={{ cardName: card.canonicalName, oracleId: card.oracleId, printingId: card.printingId, anyPrinting }}
            refusal={paperRefusal(card, anyPrinting ? "card" : "printing")}
            onAddToBinder={onAddToBinder}
          />
        )}
        <small>
          <span className="card-directory-versions">
            <CardVersionTags facts={card} />
          </span>
          {detail ?? (
            <>
              {card.printCount !== undefined && card.finishChoiceCount !== undefined
                ? `${card.printCount.toLocaleString()} ${card.printCount === 1 ? "printing" : "printings"} · ${card.finishChoiceCount.toLocaleString()} finish ${card.finishChoiceCount === 1 ? "choice" : "choices"}`
                : `${card.printingCount?.toLocaleString() ?? "Unknown"} ${card.printingCount === 1 ? "printing" : "printings"}`}
              {sort === "rarity" ? ` · ${card.setCode?.toUpperCase() ?? "Set unknown"}` : ""}
            </>
          )}
        </small>
      </div>
    </article>
  );
}
