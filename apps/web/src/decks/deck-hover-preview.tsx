import { type DeckEntry, type DeckTokenCard } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { localImageSource } from "../image-source.js";
import { faceLabel, finishLabel, formatMoney, languageName } from "../shared/formatting.js";
import { CardFlipButton, useCardFaceFlip } from "./card-face-flip.js";
import { DeckSetIcon } from "./deck-set-icon.js";
import { FoilSheen } from "./foil.js";
import { CardVersionTags } from "../shared/card-version-tags.js";
import { LowResMark } from "../shared/low-res-mark.js";
import type { Variant } from "../shared/types.js";

export type DeckHoverPreviewState = {
  entryId: string;
  state: "loading" | "ready" | "unavailable";
  variant?: Variant;
  message?: string;
};

export function defaultDeckPreviewEntry(entries: DeckEntry[]): DeckEntry | undefined {
  return entries.find((entry) => entry.board === "commander") ?? entries[0];
}

function deckPreviewPrice(variant: Variant): string {
  return variant.comparisonPrice.state === "known" ? formatMoney(variant.comparisonPrice.amount, "USD") : "No price";
}

export function DeckListHoverPreview({
  entry,
  preview,
  token,
}: {
  entry?: DeckEntry;
  preview: DeckHoverPreviewState | null;
  /** A hovered token replaces the card preview with its own image and name. */
  token?: DeckTokenCard | null;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const [failedTokenImage, setFailedTokenImage] = useState<string>();
  const variant = preview && entry && preview.entryId === entry.entryId ? preview.variant : undefined;
  // Reset the image failure when the shown face changes, so a failed back face
  // does not leave the front unavailable after flipping back.
  const face = useCardFaceFlip(variant, entry?.entryId);
  const image = face.image;
  const imageSize = image?.normalUri.state === "known" ? "normal" : "small";
  const tokenImage = token?.image
    ? localImageSource(token.image.printingId, token.image.faceIndex, "normal")
    : undefined;
  const imageSource =
    tokenImage ?? (variant && image ? localImageSource(variant.printingId, image.faceIndex, imageSize) : undefined);
  useEffect(() => {
    setImageFailed(false);
    setFailedTokenImage(undefined);
  }, [imageSource]);
  const price = variant ? deckPreviewPrice(variant) : "—";

  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the rail scrolls on short windows, so the keyboard has to reach it.
    <aside className="deck-list-preview-anchor" aria-label={token ? "Deck token" : "Deck card"} tabIndex={0}>
      <div className="deck-list-preview">
        <div className="deck-list-preview-card">
          {token ? (
            tokenImage && !imageFailed ? (
              <img
                src={
                  failedTokenImage === tokenImage && token.image
                    ? localImageSource(token.image.printingId, token.image.faceIndex, "small")
                    : tokenImage
                }
                alt={`${token.name} token preview`}
                draggable={false}
                onError={() => {
                  if (failedTokenImage === tokenImage) setImageFailed(true);
                  else setFailedTokenImage(tokenImage);
                }}
              />
            ) : (
              <div className="deck-list-preview-unavailable">
                <strong>{token.name}</strong>
                <span>{token.typeLine ?? "Token preview"}</span>
              </div>
            )
          ) : entry && variant && image && !imageFailed && imageSource ? (
            <>
              {/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: the image reports local-cache failure so the preview can keep an explicit unavailable state. */}
              <img
                className={face.surfaceClass}
                src={imageSource}
                alt={`${variant.printedName} ${faceLabel(image.faceIndex)} card preview`}
                draggable={false}
                onError={() => setImageFailed(true)}
              />
              <FoilSheen entry={entry} />
              <LowResMark status={image.status} />
            </>
          ) : (
            <div className="deck-list-preview-unavailable">
              <strong>{entry?.name ?? "Card preview"}</strong>
              <span>
                {preview?.state === "loading"
                  ? "Loading printing…"
                  : (preview?.message ?? "The card preview will appear here.")}
              </span>
            </div>
          )}
          {entry && variant && image && face.canFlip && !token && (
            <CardFlipButton className="card-flip-button--preview" flipped={face.flipped} onFlip={face.toggle} />
          )}
        </div>
        {token ? (
          <div className="deck-list-preview-title">
            <strong>{token.name}</strong>
            {token.typeLine && <span>{token.typeLine}</span>}
          </div>
        ) : (
          entry &&
          variant && (
            <>
              <div className="deck-list-preview-title">
                <strong>{variant.printedName}</strong>
                <CardVersionTags facts={variant} />
              </div>
              <div className="deck-list-preview-printing">
                <DeckSetIcon setCode={variant.setCode} rarity={variant.rarity} />
                <span className="deck-list-preview-set">{variant.setName ?? variant.setCode.toUpperCase()}</span>
                <span className="deck-list-preview-number">
                  #{variant.collectorNumber} · {finishLabel(variant.finish)}
                  {variant.language !== "en" && ` · ${languageName(variant.language)}`}
                </span>
                <strong
                  className={variant.comparisonPrice.state === "known" ? undefined : "deck-list-preview-no-price"}
                >
                  {price}
                </strong>
              </div>
            </>
          )
        )}
      </div>
    </aside>
  );
}

/** True for four seconds after a save completes; any new save attempt cancels it immediately. */
