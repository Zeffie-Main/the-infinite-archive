import { applyCursors } from "./cursor-preference.js";

const accentColors = ["white", "blue", "black", "red", "green", "grey"] as const;
export const guildThemes = [
  "azorius",
  "dimir",
  "rakdos",
  "gruul",
  "selesnya",
  "orzhov",
  "izzet",
  "golgari",
  "boros",
  "simic",
] as const;

export type AccentPreference = "gold" | (typeof accentColors)[number] | (typeof guildThemes)[number];

const accentKey = "mtg-tool.accent.v1";

function isAccentPreference(value: string | null): value is AccentPreference {
  return (
    value === "gold" || accentColors.some((color) => color === value) || guildThemes.some((guild) => guild === value)
  );
}

function isGuildTheme(value: AccentPreference): value is (typeof guildThemes)[number] {
  return guildThemes.some((guild) => guild === value);
}

function parseAccentPreference(value: string | null): AccentPreference {
  return isAccentPreference(value) ? value : "gold";
}

export function readAccentPreference(): AccentPreference {
  try {
    return parseAccentPreference(window.localStorage.getItem(accentKey));
  } catch {
    return "gold";
  }
}

/** CSS reads `data-accent` or `data-guild` on the root; gold leaves both unset. The cursors are drawn in the accent, so they follow. */
export function applyAccentPreference(preference: AccentPreference): void {
  const root = document.documentElement;
  if (isGuildTheme(preference)) {
    delete root.dataset.accent;
    root.dataset.guild = preference;
  } else {
    delete root.dataset.guild;
    if (preference === "gold") delete root.dataset.accent;
    else root.dataset.accent = preference;
  }
  applyCursors();
}

export function writeAccentPreference(preference: AccentPreference): void {
  try {
    window.localStorage.setItem(accentKey, preference);
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
  applyAccentPreference(preference);
}
