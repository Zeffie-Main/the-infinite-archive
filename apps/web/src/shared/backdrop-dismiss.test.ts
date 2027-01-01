import { describe, expect, it } from "vitest";
import { isBackdropEvent, shouldDismissOnBackdrop, type BackdropEventInput } from "./backdrop-dismiss.js";

const rect = { left: 100, top: 100, right: 300, bottom: 260 };

function wrapperInput(overrides: Partial<BackdropEventInput> = {}): BackdropEventInput {
  const backdrop = new EventTarget();
  return {
    enabled: true,
    target: backdrop,
    currentTarget: backdrop,
    nativeDialog: false,
    contentRect: null,
    point: { x: 5, y: 5 },
    ...overrides,
  };
}

function nativeInput(overrides: Partial<BackdropEventInput> = {}): BackdropEventInput {
  const dialog = new EventTarget();
  return {
    enabled: true,
    target: dialog,
    currentTarget: dialog,
    nativeDialog: true,
    contentRect: rect,
    point: { x: 5, y: 5 },
    ...overrides,
  };
}

describe("isBackdropEvent", () => {
  it("requires the event to land on the backdrop element itself", () => {
    const backdrop = new EventTarget();
    const inner = new EventTarget();
    expect(isBackdropEvent(wrapperInput({ target: inner, currentTarget: backdrop }))).toBe(false);
    expect(isBackdropEvent(wrapperInput({ target: backdrop, currentTarget: backdrop }))).toBe(true);
  });

  it("ignores backdrop clicks while dismissal is disabled", () => {
    expect(isBackdropEvent(wrapperInput({ enabled: false }))).toBe(false);
    expect(isBackdropEvent(nativeInput({ enabled: false }))).toBe(false);
  });

  it("rejects wrapper coordinates inside the interactive content box", () => {
    const backdrop = new EventTarget();
    expect(
      isBackdropEvent(wrapperInput({ target: backdrop, currentTarget: backdrop, point: { x: 200, y: 180 } })),
    ).toBe(true);
    expect(
      isBackdropEvent(
        wrapperInput({
          target: backdrop,
          currentTarget: backdrop,
          contentRect: rect,
          point: { x: 200, y: 180 },
        }),
      ),
    ).toBe(false);
    expect(
      isBackdropEvent(
        wrapperInput({ target: backdrop, currentTarget: backdrop, contentRect: rect, point: { x: 5, y: 5 } }),
      ),
    ).toBe(true);
  });

  it("treats native <dialog> padding as inside the dialog", () => {
    expect(isBackdropEvent(nativeInput({ point: { x: 150, y: 120 } }))).toBe(false);
    expect(isBackdropEvent(nativeInput({ point: { x: 120, y: 259 } }))).toBe(false);
  });

  it("accepts native <dialog> coordinates outside the dialog box", () => {
    expect(isBackdropEvent(nativeInput({ point: { x: 5, y: 5 } }))).toBe(true);
    expect(isBackdropEvent(nativeInput({ point: { x: 400, y: 400 } }))).toBe(true);
  });

  it("fails closed for a native dialog without coordinates or a content box", () => {
    expect(isBackdropEvent(nativeInput({ point: null }))).toBe(false);
    expect(isBackdropEvent(nativeInput({ contentRect: null }))).toBe(false);
  });
});

describe("shouldDismissOnBackdrop", () => {
  it("requires both the pointerdown and the click on the backdrop", () => {
    expect(shouldDismissOnBackdrop({ ...wrapperInput(), pointerDownOnBackdrop: false })).toBe(false);
    expect(shouldDismissOnBackdrop({ ...wrapperInput(), pointerDownOnBackdrop: true })).toBe(true);
  });

  it("does not dismiss when a selection began inside the dialog and ended outside", () => {
    const dialog = new EventTarget();
    // The pointerdown inside the dialog fails the first check, so the click on
    // the backdrop has no qualifying origin.
    const pointerDown = isBackdropEvent(
      nativeInput({ target: dialog, currentTarget: dialog, point: { x: 150, y: 120 } }),
    );
    expect(pointerDown).toBe(false);
    expect(
      shouldDismissOnBackdrop({
        ...nativeInput({ target: dialog, currentTarget: dialog, point: { x: 5, y: 5 } }),
        pointerDownOnBackdrop: pointerDown,
      }),
    ).toBe(false);
  });

  it("does not dismiss when the click lands back inside the dialog", () => {
    expect(
      shouldDismissOnBackdrop({
        ...nativeInput({ point: { x: 150, y: 120 } }),
        pointerDownOnBackdrop: true,
      }),
    ).toBe(false);
  });

  it("does not dismiss when work made the dialog busy between pointerdown and click", () => {
    expect(
      shouldDismissOnBackdrop({
        ...nativeInput({ enabled: false, point: { x: 5, y: 5 } }),
        pointerDownOnBackdrop: true,
      }),
    ).toBe(false);
  });
});
