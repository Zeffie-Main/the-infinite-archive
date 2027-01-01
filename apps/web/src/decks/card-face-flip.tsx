import type { PrintingTextFace } from "@mtg-tool/shared";
import { useState } from "react";
import { Icon } from "../shared/icons.js";
import type { ImageReference, Variant } from "../shared/types.js";

/** The one known image of a logical face; a card never borrows its other face's scan. */
export function knownFaceImage(variant: Variant | undefined, faceIndex: number): ImageReference | undefined {
  return variant?.images.find(
    (image) => image.faceIndex === faceIndex && (image.normalUri.state === "known" || image.smallUri.state === "known"),
  );
}

/** The front image keeps the old preview rule: the first face with a known scan, whatever its face index. */
function firstKnownImage(variant: Variant | undefined): ImageReference | undefined {
  return variant?.images.find((image) => image.normalUri.state === "known" || image.smallUri.state === "known");
}

/** Only the catalog's own face facts and second scan grant a back face; a card's name never guesses one. */
export function hasSecondFace(variant: Variant | undefined): boolean {
  const back = variant?.textFaces[1];
  return Boolean(back && knownFaceImage(variant, back.faceIndex));
}

/** A surface turns each time it flips; the back and return turns run in opposite directions. */
export function cardFlipSurfaceClass(flipped: boolean, turns: number): string {
  const direction = turns > 0 ? (flipped ? "back" : "front") : undefined;
  return `card-flip-surface${flipped ? " card-flip-surface--back" : ""}${
    direction ? ` card-flip-surface--turn-${direction}` : ""
  }`;
}

/**
 * One card's shown face for the hover preview: front until flipped, and front
 * again as soon as the previewed card changes. The reset happens in the same
 * render, so the next card never paints the previous card's back face.
 */
export function useCardFaceFlip(variant: Variant | undefined, resetKey: string | undefined) {
  const [state, setState] = useState({ key: resetKey, flipped: false, turns: 0 });
  if (state.key !== resetKey) setState({ key: resetKey, flipped: false, turns: 0 });
  const canFlip = hasSecondFace(variant);
  const flipped = state.flipped && canFlip;
  const textFace: PrintingTextFace | undefined = flipped ? variant?.textFaces[1] : variant?.textFaces[0];
  return {
    canFlip,
    flipped,
    image: flipped ? knownFaceImage(variant, variant?.textFaces[1]?.faceIndex ?? 0) : firstKnownImage(variant),
    textFace,
    surfaceClass: cardFlipSurfaceClass(flipped, state.turns),
    toggle: () =>
      setState((current) => (canFlip ? { ...current, flipped: !current.flipped, turns: current.turns + 1 } : current)),
  };
}

/** The shared flip control: a small arrow that keeps its click away from the card itself. */
export function CardFlipButton({
  className,
  flipped,
  onFlip,
}: {
  className?: string;
  flipped: boolean;
  onFlip: () => void;
}) {
  return (
    <button
      type="button"
      className={className ? `card-flip-button ${className}` : "card-flip-button"}
      aria-label="Flip card"
      aria-pressed={flipped}
      onClick={(event) => {
        event.stopPropagation();
        onFlip();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onDragStart={(event) => event.preventDefault()}
    >
      <span className="card-flip-glyph" aria-hidden="true">
        <Icon name="flip" className="ui-icon--label" />
      </span>
    </button>
  );
}
