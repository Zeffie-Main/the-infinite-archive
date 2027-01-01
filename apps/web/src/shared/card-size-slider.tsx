import { useSyncExternalStore } from "react";
import { cardSizeEvent, cardSizes, readCardSizeStep, writeCardSizeStep } from "../card-size-preference.js";
import "./card-size-slider.css";

function subscribe(onChange: () => void) {
  window.addEventListener(cardSizeEvent, onChange);
  return () => window.removeEventListener(cardSizeEvent, onChange);
}

/** One size for the cards of every picture view; each copy shows the same step. */
export function CardSizeSlider() {
  const step = useSyncExternalStore(subscribe, readCardSizeStep);
  const position = `${step} of ${cardSizes.length}`;
  return (
    <label className="card-size-slider" title={`Card size: ${position}`}>
      Card size
      <input
        type="range"
        min={1}
        max={cardSizes.length}
        value={step}
        aria-valuetext={position}
        onChange={(event) => writeCardSizeStep(Number(event.currentTarget.value))}
      />
    </label>
  );
}
