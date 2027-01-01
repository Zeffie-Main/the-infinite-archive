/** Smallest card width in px for each step of the Card size slider. */
export const cardSizes = [140, 170, 210, 260, 340] as const;

const cardSizeKey = "mtg-tool.card-size.v1";
export const cardSizeEvent = "mtg-tool:card-size";

/** The choice while storage is unavailable; it lasts for this session. */
let unsavedStep: number | undefined;

function parseCardSizeStep(value: string | null): number | undefined {
  return value && /^[1-5]$/.test(value) ? Number(value) : undefined;
}

/** Until the slider is moved, the step follows the window. */
function windowCardSizeStep(): number {
  return window.innerWidth < 1400 ? 2 : window.innerWidth < 2200 ? 3 : 4;
}

/** The step from 1 to 5. */
export function readCardSizeStep(): number {
  if (unsavedStep) return unsavedStep;
  try {
    return parseCardSizeStep(window.localStorage.getItem(cardSizeKey)) ?? windowCardSizeStep();
  } catch {
    return windowCardSizeStep();
  }
}

export function cardSizePx(): number {
  return cardSizes[readCardSizeStep() - 1]!;
}

/** Every picture grid reads `--card-size` from the root, so a step needs no React render of the tiles. */
function applyCardSize(): void {
  const size = `${cardSizePx()}px`;
  const { style } = document.documentElement;
  if (style.getPropertyValue("--card-size") === size) return;
  style.setProperty("--card-size", size);
  window.dispatchEvent(new Event(cardSizeEvent));
}

export function writeCardSizeStep(step: number): void {
  try {
    window.localStorage.setItem(cardSizeKey, String(step));
    unsavedStep = undefined;
  } catch {
    unsavedStep = step;
  }
  applyCardSize();
}

export function followCardSize(): void {
  applyCardSize();
  window.addEventListener("resize", applyCardSize);
}
