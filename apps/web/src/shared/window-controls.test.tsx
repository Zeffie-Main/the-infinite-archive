// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasWindowControls,
  onDesktopCloseRequest,
  WindowControls,
  type WindowControlsApi,
  windowDragProps,
} from "./window-controls.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Shell = { archiveShell?: { windowControls?: WindowControlsApi } };

describe("window controls", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (window as Window & Shell).archiveShell;
  });

  function stubApi() {
    let listener: ((maximised: boolean) => void) | undefined;
    const api = {
      minimise: vi.fn(),
      toggleMaximise: vi.fn(),
      close: vi.fn(),
      onMaximisedChange: vi.fn((next: (maximised: boolean) => void) => {
        listener = next;
        return () => {};
      }),
    };
    (window as Window & Shell).archiveShell = { windowControls: api };
    return { api, maximised: (value: boolean) => act(async () => listener?.(value)) };
  }

  it("renders nothing without the desktop API", async () => {
    expect(hasWindowControls()).toBe(false);
    await act(async () => root.render(<WindowControls />));
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("renders the three buttons and calls the API", async () => {
    const { api } = stubApi();
    expect(hasWindowControls()).toBe(true);
    await act(async () => root.render(<WindowControls />));

    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Minimise window",
      "Maximise window",
      "Close window",
    ]);
    for (const button of buttons) act(() => button.click());
    expect(api.minimise).toHaveBeenCalledOnce();
    expect(api.toggleMaximise).toHaveBeenCalledOnce();
    expect(api.close).toHaveBeenCalledOnce();
  });

  it("switches to the restore glyph when maximised", async () => {
    const { maximised } = stubApi();
    await act(async () => root.render(<WindowControls />));
    expect(container.querySelector('button[aria-label="Maximise window"]')).not.toBeNull();
    await maximised(true);
    expect(container.querySelector('button[aria-label="Restore window"]')).not.toBeNull();
    expect(container.querySelectorAll('button[aria-label="Restore window"] svg > *')).toHaveLength(2);
  });

  it("moves the window from the bar's empty space only, and a double click does not maximize", async () => {
    const { api } = stubApi();
    expect(windowDragProps()).toEqual({});
    const drag = vi.fn();
    Object.assign(api, { drag });
    await act(async () =>
      root.render(
        <header {...windowDragProps()}>
          <a href="#cards">Cards</a>
          <span>Cards ready</span>
          <dialog open>
            <p>Settings</p>
          </dialog>
        </header>,
      ),
    );
    const header = container.querySelector("header")!;
    let captured = false;
    header.setPointerCapture = () => {
      captured = true;
    };
    header.hasPointerCapture = () => captured;
    const fire = (target: Element, type: string, init: PointerEventInit = {}) => {
      const event = new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
      act(() => void target.dispatchEvent(event));
      return event.defaultPrevented;
    };
    for (const target of [header.querySelector("a")!, header.querySelector("p")!]) {
      fire(target, "pointerdown");
      fire(target, "pointermove");
      fire(target, "dblclick");
      expect(fire(target, "mousedown")).toBe(false);
    }
    fire(header, "pointerdown", { button: 2 });
    expect(drag).not.toHaveBeenCalled();

    fire(header.querySelector("span")!, "pointerdown");
    expect(fire(header.querySelector("span")!, "mousedown")).toBe(true);
    fire(header, "pointermove");
    fire(header, "lostpointercapture");
    expect(drag.mock.calls).toEqual([["start"], ["move"], ["end"]]);
    fire(header, "dblclick");
    fire(header.querySelector("span")!, "dblclick");
    expect(api.toggleMaximise).not.toHaveBeenCalled();
  });

  it("drags a bar inside a dialog, but not a dialog inside the bar", async () => {
    const { api } = stubApi();
    const drag = vi.fn();
    Object.assign(api, { drag });
    await act(async () =>
      root.render(
        <div>
          <dialog open>
            <header data-testid="in-dialog" {...windowDragProps()}>
              <span>Settings header</span>
            </header>
          </dialog>
          <header data-testid="with-dialog" {...windowDragProps()}>
            <dialog open>
              <p>Nested</p>
            </dialog>
          </header>
        </div>,
      ),
    );
    for (const header of container.querySelectorAll("header")) {
      header.setPointerCapture = () => {};
      header.hasPointerCapture = () => false;
    }
    const fire = (target: Element, type: string) => {
      const event = new PointerEvent(type, { bubbles: true, cancelable: true, button: 0 });
      act(() => void target.dispatchEvent(event));
      return event.defaultPrevented;
    };
    const inDialog = container.querySelector('[data-testid="in-dialog"]')!;
    const nestedTarget = container.querySelector('[data-testid="with-dialog"] p')!;
    fire(nestedTarget, "pointerdown");
    expect(drag).not.toHaveBeenCalled();
    expect(fire(nestedTarget, "mousedown")).toBe(false);

    fire(inDialog.querySelector("span")!, "pointerdown");
    expect(drag).toHaveBeenCalledWith("start");
    expect(fire(inDialog.querySelector("span")!, "mousedown")).toBe(true);
  });

  it("hands the close decision to the desktop shell and is a no-op in the browser", () => {
    const decide = async (): Promise<boolean | "unsaved"> => "unsaved";
    expect(onDesktopCloseRequest(decide)).toBeTypeOf("function");
    const stop = vi.fn();
    const onCloseRequest = vi.fn(() => stop);
    (window as unknown as { archiveShell?: unknown }).archiveShell = { onCloseRequest };
    onDesktopCloseRequest(decide)();
    expect(onCloseRequest).toHaveBeenCalledWith(decide);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("asks every page with something to save, and goes on asking the one that stays", async () => {
    let decide: (() => Promise<boolean | "unsaved">) | undefined;
    (window as unknown as { archiveShell?: unknown }).archiveShell = {
      onCloseRequest: (next: typeof decide) => {
        decide = next;
        return () => {
          if (decide === next) decide = undefined;
        };
      },
    };
    let deck: boolean | "unsaved" = true;
    let wishlist: boolean | "unsaved" = "unsaved";
    onDesktopCloseRequest(async () => deck);
    const leave = onDesktopCloseRequest(async () => wishlist, "wishlist");
    await expect(decide!()).resolves.toBe("unsaved");
    wishlist = true;
    await expect(decide!()).resolves.toBe(true);
    leave();
    deck = "unsaved";
    await expect(decide!()).resolves.toBe("unsaved");
  });
});
