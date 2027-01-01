// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyThemePreference, readThemePreference, writeThemePreference } from "./theme-preference.js";

const themeKey = "mtg-tool.theme.v1";
const originalMatchMedia = window.matchMedia;

type ChangeListener = () => void;

function mediaQuery(initial: boolean) {
  let matches = initial;
  const listeners = new Set<ChangeListener>();
  const query = {
    get matches() {
      return matches;
    },
    media: "(prefers-color-scheme: light)",
    addEventListener: vi.fn((event: string, listener: ChangeListener) => {
      if (event === "change") listeners.add(listener);
    }),
    removeEventListener: vi.fn((event: string, listener: ChangeListener) => {
      if (event === "change") listeners.delete(listener);
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
    onchange: null,
  } as unknown as MediaQueryList;
  return {
    query,
    listeners,
    set(next: boolean) {
      matches = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  applyThemePreference("dark");
});

afterEach(() => {
  applyThemePreference("dark");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  vi.restoreAllMocks();
});

describe("theme preference storage", () => {
  it.each(["dark", "light"] as const)("stores and applies %s", (theme) => {
    window.localStorage.setItem(themeKey, theme);
    expect(readThemePreference()).toBe(theme);
    applyThemePreference(readThemePreference());
    expect(document.documentElement.dataset.theme).toBe(theme === "light" ? "light" : undefined);
    window.localStorage.clear();
    writeThemePreference(theme);
    expect(readThemePreference()).toBe(theme);
    expect(window.localStorage.getItem(themeKey)).toBe(theme);
    expect(document.documentElement.dataset.theme).toBe(theme === "light" ? "light" : undefined);
  });

  it("stores system and follows the media query", () => {
    const media = mediaQuery(false);
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: () => media.query });
    writeThemePreference("system");
    expect(readThemePreference()).toBe("system");
    expect(window.localStorage.getItem(themeKey)).toBe("system");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    media.set(true);
    expect(document.documentElement.dataset.theme).toBe("light");
    media.set(false);
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("keeps one media listener when System is applied again", () => {
    const media = mediaQuery(true);
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: () => media.query });
    applyThemePreference("system");
    applyThemePreference("system");
    expect(media.listeners.size).toBe(1);
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("stops following the media query after choosing Dark or Light", () => {
    const media = mediaQuery(true);
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: () => media.query });
    applyThemePreference("system");
    expect(document.documentElement.dataset.theme).toBe("light");
    applyThemePreference("dark");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(media.listeners.size).toBe(0);
    media.set(true);
    expect(document.documentElement.dataset.theme).toBeUndefined();
    applyThemePreference("system");
    media.set(false);
    applyThemePreference("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(media.listeners.size).toBe(0);
    media.set(false);
    media.set(true);
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("treats a corrupt stored value as dark with no root attribute", () => {
    window.localStorage.setItem(themeKey, "sepia");
    expect(readThemePreference()).toBe("dark");
    applyThemePreference(readThemePreference());
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("falls back to dark when storage reads throw and still applies when writes throw", () => {
    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readThemePreference()).toBe("dark");
    vi.restoreAllMocks();
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => writeThemePreference("light")).not.toThrow();
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});
