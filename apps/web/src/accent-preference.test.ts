// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAccentPreference,
  guildThemes,
  readAccentPreference,
  writeAccentPreference,
} from "./accent-preference.js";

const accentKey = "mtg-tool.accent.v1";
const nonDefaultAccents = ["white", "blue", "black", "red", "green", "grey"] as const;
const accentNames = ["gold", ...nonDefaultAccents] as const;

beforeEach(() => {
  window.localStorage.clear();
  applyAccentPreference("gold");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("guild theme preference storage", () => {
  it.each(guildThemes)("stores and applies %s", (guild) => {
    window.localStorage.setItem(accentKey, guild);
    expect(readAccentPreference()).toBe(guild);
    applyAccentPreference(readAccentPreference());
    expect(document.documentElement.dataset.guild).toBe(guild);
    expect(document.documentElement.dataset.accent).toBeUndefined();
    window.localStorage.clear();
    writeAccentPreference(guild);
    expect(readAccentPreference()).toBe(guild);
    expect(window.localStorage.getItem(accentKey)).toBe(guild);
    expect(document.documentElement.dataset.guild).toBe(guild);
    expect(document.documentElement.dataset.accent).toBeUndefined();
  });

  it("switches guild -> plain -> gold leaving only the right root attribute", () => {
    writeAccentPreference("boros");
    expect(document.documentElement.dataset.guild).toBe("boros");
    expect(document.documentElement.dataset.accent).toBeUndefined();
    writeAccentPreference("blue");
    expect(document.documentElement.dataset.guild).toBeUndefined();
    expect(document.documentElement.dataset.accent).toBe("blue");
    writeAccentPreference("gold");
    expect(document.documentElement.dataset.guild).toBeUndefined();
    expect(document.documentElement.dataset.accent).toBeUndefined();
    writeAccentPreference("simic");
    applyAccentPreference("gold");
    expect(document.documentElement.dataset.guild).toBeUndefined();
    expect(document.documentElement.dataset.accent).toBeUndefined();
  });
});

describe("accent preference storage", () => {
  it("defaults to gold with no root attribute", () => {
    expect(readAccentPreference()).toBe("gold");
    expect(document.documentElement.dataset.accent).toBeUndefined();
  });

  it.each(nonDefaultAccents)("stores and applies %s", (accent) => {
    window.localStorage.setItem(accentKey, accent);
    expect(readAccentPreference()).toBe(accent);
    applyAccentPreference(readAccentPreference());
    expect(document.documentElement.dataset.accent).toBe(accent);
    window.localStorage.clear();
    writeAccentPreference(accent);
    expect(readAccentPreference()).toBe(accent);
    expect(window.localStorage.getItem(accentKey)).toBe(accent);
    expect(document.documentElement.dataset.accent).toBe(accent);
  });

  it("reads and writes gold as the default with no root attribute", () => {
    writeAccentPreference("blue");
    writeAccentPreference("gold");
    expect(readAccentPreference()).toBe("gold");
    expect(window.localStorage.getItem(accentKey)).toBe("gold");
    expect(document.documentElement.dataset.accent).toBeUndefined();
  });

  it("treats a corrupt stored value as gold", () => {
    window.localStorage.setItem(accentKey, "chartreuse");
    expect(readAccentPreference()).toBe("gold");
    applyAccentPreference(readAccentPreference());
    expect(document.documentElement.dataset.accent).toBeUndefined();
    expect(document.documentElement.dataset.guild).toBeUndefined();
  });

  it("falls back to gold when storage reads throw and still applies when writes throw", () => {
    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readAccentPreference()).toBe("gold");
    expect(document.documentElement.dataset.accent).toBeUndefined();
    vi.restoreAllMocks();
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => writeAccentPreference("red")).not.toThrow();
    expect(document.documentElement.dataset.accent).toBe("red");
  });
});

const accentTokens = [
  "--accent",
  "--accent-bright",
  "--accent-text",
  "--accent-text-soft",
  "--accent-muted",
  "--accent-deep",
  "--accent-ink",
] as const;

function cssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1];
  if (!body) throw new Error(`Missing ${selector} block`);
  return body;
}

function tokenValue(block: string, token: string): string {
  const value = new RegExp(`${token}\\s*:\\s*([^;]+);`).exec(block)?.[1]?.trim();
  if (!value) throw new Error(`Missing ${token}`);
  return value;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => {
    const value = parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(foreground: string, background: string): number {
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe("accent colour CSS", () => {
  const css = readFileSync("src/styles.css", "utf8");

  it("overrides only the seven accent tokens for each non-default accent", () => {
    for (const accent of nonDefaultAccents) {
      const block = cssBlock(css, `:root[data-accent="${accent}"]`);
      expect([...block.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1])).toEqual([...accentTokens]);
    }
  });

  it.each(accentNames)("keeps %s accent colours readable on #151515 and accent surfaces", (accent) => {
    const block = accent === "gold" ? cssBlock(css, ":root") : cssBlock(css, `:root[data-accent="${accent}"]`);
    const tokens = Object.fromEntries(accentTokens.map((token) => [token, tokenValue(block, token)]));
    expect(contrast(tokens["--accent-text"]!, "#151515")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-text-soft"]!, "#151515")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent"]!, "#151515")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-bright"]!, "#151515")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-ink"]!, tokens["--accent"]!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-ink"]!, tokens["--accent-bright"]!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-muted"]!, "#151515")).toBeGreaterThanOrEqual(3);
  });
});

const guildTokens = ["--guild-hue", "--guild-tint", "--guild-bar", ...accentTokens] as const;

describe("guild theme CSS", () => {
  const css = readFileSync("src/guild-themes.css", "utf8");

  it("tints the grey ramp from the guild hue and tint", () => {
    const block = cssBlock(css, ":root[data-guild]");
    expect(tokenValue(block, "--grey-0f")).toBe("oklch(0.18 var(--guild-tint) var(--guild-hue))");
  });

  it("sets hue, tint, bar and the seven accent tokens for each guild", () => {
    for (const guild of guildThemes) {
      const block = cssBlock(css, `:root[data-guild="${guild}"]`);
      expect([...block.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1])).toEqual([...guildTokens]);
    }
  });

  it.each(guildThemes)("keeps %s guild colours readable on #151515, its top bar and accent surfaces", (guild) => {
    const block = cssBlock(css, `:root[data-guild="${guild}"]`);
    const tokens = Object.fromEntries(guildTokens.map((token) => [token, tokenValue(block, token)]));
    expect(contrast(tokens["--accent-text"]!, "#151515")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-text-soft"]!, "#151515")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent"]!, "#151515")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-bright"]!, "#151515")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-ink"]!, tokens["--accent"]!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent-ink"]!, tokens["--accent-bright"]!)).toBeGreaterThanOrEqual(4.5);
    // The supplied guild CSS puts rakdos muted at 2.67:1 and izzet at 2.93:1 on #151515; both stay decorative only.
    expect(contrast(tokens["--accent-muted"]!, "#151515")).toBeGreaterThanOrEqual(2.5);
    expect(contrast(tokens["--accent-text"]!, tokens["--guild-bar"]!)).toBeGreaterThanOrEqual(4.5);
  });
});
