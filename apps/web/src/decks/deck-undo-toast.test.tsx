// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckUndoToast } from "./decks-screen.js";
import { UNDO_WINDOW_MS } from "./undo-window.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rect = (left: number, top: number, right: number, bottom: number) =>
  ({ left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top }) as unknown as DOMRect;

describe("DeckUndoToast", () => {
  let container: HTMLDivElement;
  let root: Root;
  let onUndo: ReturnType<typeof vi.fn<() => void>>;
  let onRedo: ReturnType<typeof vi.fn<() => void>>;
  let onClose: ReturnType<typeof vi.fn<() => void>>;
  let onTimeout: ReturnType<typeof vi.fn<() => void>>;

  const toast = () => container.querySelector<HTMLDivElement>(".deck-undo-toast")!;
  const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

  const render = (restartKey = 0) =>
    act(() =>
      root.render(
        <DeckUndoToast
          label="Deck changes saved."
          canUndo
          canRedo
          busy={false}
          saveFailed={false}
          restartKey={restartKey}
          onUndo={onUndo}
          onRedo={onRedo}
          onTimeout={onTimeout}
          onClose={onClose}
        />,
      ),
    );

  /** The undo button sits at 180..218 x 11..49; redo at 226..264. */
  const mouse = (type: string, target: Element, clientX: number, clientY: number, detail = 1) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, detail });
    act(() => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    onUndo = vi.fn<() => void>();
    onRedo = vi.fn<() => void>();
    onClose = vi.fn<() => void>();
    onTimeout = vi.fn<() => void>(() => onClose());
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("closes 10 s after the latest change while focus is left on a button", async () => {
    await render();
    const undo = button("Undo deck change");
    undo.getBoundingClientRect = () => rect(180, 11, 218, 49);
    act(() => undo.focus());
    expect(document.activeElement).toBe(undo);

    await act(async () => vi.advanceTimersByTime(UNDO_WINDOW_MS - 1));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("restarts the 10 s for a new change", async () => {
    await render();
    await act(async () => vi.advanceTimersByTime(9000));
    await render(1);
    await act(async () => vi.advanceTimersByTime(9000));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("dismisses on a left click on the body", async () => {
    await render();
    mouse("click", toast(), 10, 30);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onUndo).not.toHaveBeenCalled();
    expect(onRedo).not.toHaveBeenCalled();
  });

  it("dismisses on a right click on the body and suppresses the context menu", async () => {
    await render();
    expect(mouse("contextmenu", toast(), 10, 30)).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a click within the dead zone around the buttons", async () => {
    await render();
    const undo = button("Undo deck change");
    undo.getBoundingClientRect = () => rect(180, 11, 218, 49);
    // 12 px left of the undo button, but not on it.
    mouse("click", toast(), 170, 30);
    mouse("contextmenu", toast(), 170, 30);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps undo and redo working during the window without dismissing it", async () => {
    await render();
    const undo = button("Undo deck change");
    const redo = button("Redo deck change");
    undo.getBoundingClientRect = () => rect(180, 11, 218, 49);
    redo.getBoundingClientRect = () => rect(226, 11, 264, 49);

    mouse("click", undo, 199, 30);
    mouse("click", redo, 244, 30);
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onRedo).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});
