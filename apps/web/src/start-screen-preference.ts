export type StartScreenPreference = "home" | "cards" | "collection" | "decks" | "wishlist" | "last-used";
export type StartScreen = "home" | "cards" | "collection" | "decks" | "wishlist";

const startScreenKey = "mtg-tool.start-screen.v1";
const lastScreenKey = "mtg-tool.last-screen.v1";

const startScreenPreferences: StartScreenPreference[] = [
  "home",
  "cards",
  "collection",
  "decks",
  "wishlist",
  "last-used",
];
const startScreens: StartScreen[] = ["home", "cards", "collection", "decks", "wishlist"];
const screenHashes: Record<Exclude<StartScreen, "home">, string> = {
  cards: "#cards",
  collection: "#collection",
  decks: "#decks",
  wishlist: "#wishlist",
};

function parseStartScreenPreference(value: string | null): StartScreenPreference {
  return startScreenPreferences.includes(value as StartScreenPreference) ? (value as StartScreenPreference) : "home";
}

function parseStartScreen(value: string | null): StartScreen {
  return startScreens.includes(value as StartScreen) ? (value as StartScreen) : "home";
}

export function readStartScreenPreference(): StartScreenPreference {
  try {
    return parseStartScreenPreference(window.localStorage.getItem(startScreenKey));
  } catch {
    return "home";
  }
}

export function writeStartScreenPreference(preference: StartScreenPreference): void {
  try {
    window.localStorage.setItem(startScreenKey, preference);
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
}

/** The last top-level screen shown, remembered for the Last used start choice. */
export function rememberStartScreen(screen: StartScreen): void {
  try {
    window.localStorage.setItem(lastScreenKey, screen);
  } catch {
    /* The last screen is only a shortcut for the next start. */
  }
}

function readLastScreen(): StartScreen {
  try {
    return parseStartScreen(window.localStorage.getItem(lastScreenKey));
  } catch {
    return "home";
  }
}

/** The hash to open on: an existing route always wins, and a bare address uses the chosen screen. */
export function resolveStartHash(hash: string): string {
  if (hash !== "" && hash !== "#") return hash;
  const preference = readStartScreenPreference();
  const screen = preference === "last-used" ? readLastScreen() : preference;
  return screen === "home" ? hash : screenHashes[screen];
}

export function applyStartScreen(): void {
  const hash = window.location.hash;
  const next = resolveStartHash(hash);
  if (next !== hash) window.history.replaceState(window.history.state, "", next);
}
