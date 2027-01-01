// @vitest-environment happy-dom
import type { Variant } from "../shared/types.js";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { hasSecondFace, useCardFaceFlip } from "./card-face-flip.js";

const unknown = { state: "unknown", reason: "unresolved" } as const;

function face(faceIndex: number) {
  return {
    faceIndex,
    oracleText: unknown,
    printedText: unknown,
    flavorText: unknown,
    oracleSource: unknown,
    printingSource: unknown,
  };
}

function image(faceIndex: number) {
  return {
    faceIndex,
    status: "highres_scan" as const,
    smallUri: { state: "known" as const, value: `https://x/${faceIndex}-small.jpg` },
    normalUri: { state: "known" as const, value: `https://x/${faceIndex}-normal.jpg` },
    provider: "scryfall",
    sourceSnapshotId: "snapshot",
  };
}

function variant(textFaces: number[], imageFaces: number[] = textFaces): Variant {
  return {
    printingId: "20000000-0000-4000-8000-000000000001",
    canonicalName: "Fixture Card",
    printedName: "Fixture Card",
    setCode: "tst",
    setName: "Test Fixture Set",
    collectorNumber: "1",
    language: "en",
    releasedAt: unknown,
    rarity: { state: "unknown", reason: "not-provided" },
    games: ["paper"],
    finish: "nonfoil",
    eligible: true,
    exclusionReasons: [],
    observations: [],
    images: imageFaces.map(image),
    textFaces: textFaces.map(face),
    comparisonPrice: { state: "missing" },
    isResolvedPrinting: true,
  };
}

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
let hook: ReturnType<typeof useCardFaceFlip>;

function Harness({ card, resetKey }: { card: Variant | undefined; resetKey: string }) {
  hook = useCardFaceFlip(card, resetKey);
  return (
    <button type="button" onClick={hook.toggle}>
      {hook.flipped ? `back:${hook.textFace?.faceIndex}` : `front:${hook.textFace?.faceIndex}`}
    </button>
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

test("only a card whose catalog data has a second face can flip", async () => {
  await act(async () => root.render(<Harness card={variant([0])} resetKey="single" />));
  expect(hasSecondFace(variant([0]))).toBe(false);
  expect(hook.canFlip).toBe(false);
  await act(async () => container.querySelector("button")?.click());
  expect(container.querySelector("button")?.textContent).toBe("front:0");
  expect(hook.flipped).toBe(false);

  await act(async () => root.render(<Harness card={variant([0, 1])} resetKey="dfc" />));
  expect(hasSecondFace(variant([0, 1]))).toBe(true);
  expect(hook.canFlip).toBe(true);
  await act(async () => container.querySelector("button")?.click());
  expect(container.querySelector("button")?.textContent).toBe("back:1");
  expect(hook.image?.faceIndex).toBe(1);
});

test("a front face with no matching text index still shows its first known image and never flips", async () => {
  await act(async () => root.render(<Harness card={variant([], [0])} resetKey="no-text-face" />));
  expect(hook.canFlip).toBe(false);
  expect(hook.image?.faceIndex).toBe(0);
  expect(hook.textFace).toBeUndefined();

  await act(async () => root.render(<Harness card={variant([1], [0])} resetKey="mismatched-index" />));
  expect(hook.canFlip).toBe(false);
  expect(hook.image?.faceIndex).toBe(0);
  expect(hook.flipped).toBe(false);
  await act(async () => container.querySelector("button")?.click());
  expect(container.querySelector("button")?.textContent).toBe("front:1");
});

test("flipping back returns the front face, and a new previewed card resets it", async () => {
  await act(async () => root.render(<Harness card={variant([0, 1])} resetKey="first" />));
  await act(async () => container.querySelector("button")?.click());
  expect(container.querySelector("button")?.textContent).toBe("back:1");
  await act(async () => container.querySelector("button")?.click());
  expect(container.querySelector("button")?.textContent).toBe("front:0");

  await act(async () => container.querySelector("button")?.click());
  expect(container.querySelector("button")?.textContent).toBe("back:1");
  await act(async () => root.render(<Harness card={variant([0, 1])} resetKey="second" />));
  expect(container.querySelector("button")?.textContent).toBe("front:0");
  expect(hook.flipped).toBe(false);
});

test("both flip directions get a turn, and a new previewed card has none", async () => {
  await act(async () => root.render(<Harness card={variant([0, 1])} resetKey="turns" />));
  expect(hook.surfaceClass).toBe("card-flip-surface");

  await act(async () => container.querySelector("button")?.click());
  expect(hook.surfaceClass).toBe("card-flip-surface card-flip-surface--back card-flip-surface--turn-back");

  await act(async () => container.querySelector("button")?.click());
  expect(hook.surfaceClass).toBe("card-flip-surface card-flip-surface--turn-front");

  await act(async () => container.querySelector("button")?.click());
  expect(hook.surfaceClass).toBe("card-flip-surface card-flip-surface--back card-flip-surface--turn-back");

  await act(async () => root.render(<Harness card={variant([0, 1])} resetKey="next" />));
  expect(hook.surfaceClass).toBe("card-flip-surface");
});
