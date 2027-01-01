export type DeckFormatPreference = "commander-paper-multiplayer" | "modern-paper" | "no-format";

const deckFormatKey = "mtg-tool.deck-format.v1";

function parseDeckFormatPreference(value: string | null): DeckFormatPreference {
  return value === "commander-paper-multiplayer" || value === "modern-paper" || value === "no-format"
    ? value
    : "commander-paper-multiplayer";
}

export function readDeckFormatPreference(): DeckFormatPreference {
  try {
    return parseDeckFormatPreference(window.localStorage.getItem(deckFormatKey));
  } catch {
    return "commander-paper-multiplayer";
  }
}

export function writeDeckFormatPreference(preference: DeckFormatPreference): void {
  try {
    window.localStorage.setItem(deckFormatKey, preference);
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
}
