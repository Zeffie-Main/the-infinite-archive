// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardSizeEvent, followCardSize, readCardSizeStep, writeCardSizeStep } from "./card-size-preference.js";

const cardSizeKey = "mtg-tool.card-size.v1";
const appliedSize = () => document.documentElement.style.getPropertyValue("--card-size");
const resizeTo = (width: number) => {
  vi.stubGlobal("innerWidth", width);
  window.dispatchEvent(new Event("resize"));
};

followCardSize();

beforeEach(() => {
  window.localStorage.clear();
  resizeTo(1920);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("card size", () => {
  it.each([
    [1399, 2, "170px"],
    [1400, 3, "210px"],
    [2199, 3, "210px"],
    [2200, 4, "260px"],
  ])("follows a %i px window with step %i until a size is chosen", (width, step, size) => {
    resizeTo(width);
    expect(readCardSizeStep()).toBe(step);
    expect(appliedSize()).toBe(size);
  });

  it("keeps a chosen size when the window changes", () => {
    writeCardSizeStep(1);
    expect(window.localStorage.getItem(cardSizeKey)).toBe("1");
    resizeTo(2560);
    expect(readCardSizeStep()).toBe(1);
    expect(appliedSize()).toBe("140px");
  });

  it.each(["0", "6", "2.5", "large", ""])("ignores the bad stored value %j", (value) => {
    window.localStorage.setItem(cardSizeKey, value);
    expect(readCardSizeStep()).toBe(3);
  });

  it("tells the page only when the size really changes", () => {
    const changed = vi.fn();
    window.addEventListener(cardSizeEvent, changed);
    resizeTo(1900);
    expect(changed).not.toHaveBeenCalled();
    writeCardSizeStep(5);
    expect(changed).toHaveBeenCalledOnce();
    window.removeEventListener(cardSizeEvent, changed);
  });

  it("keeps the choice for this session while storage is unavailable", () => {
    const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    writeCardSizeStep(5);
    expect(readCardSizeStep()).toBe(5);
    expect(appliedSize()).toBe("340px");
    storage.mockRestore();
    writeCardSizeStep(4);
    expect(readCardSizeStep()).toBe(4);
  });
});
