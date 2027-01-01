export const spellbookRefreshKey = "mtg-tool.spellbook-refresh.v1";

/** The app asks Commander Spellbook about a deck when its bracket opens unless the user turns this off. */
export function readSpellbookRefreshPreference(): boolean {
  try {
    return window.localStorage.getItem(spellbookRefreshKey) !== "off";
  } catch {
    return true;
  }
}

export function writeSpellbookRefreshPreference(on: boolean): void {
  try {
    window.localStorage.setItem(spellbookRefreshKey, on ? "on" : "off");
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
}
