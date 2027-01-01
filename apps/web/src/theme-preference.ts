export type ThemePreference = "dark" | "light" | "system";

const themeKey = "mtg-tool.theme.v1";
const lightQuery = "(prefers-color-scheme: light)";

let systemQuery: MediaQueryList | null = null;
let systemListener: (() => void) | null = null;

function isThemePreference(value: string | null): value is ThemePreference {
  return value === "dark" || value === "light" || value === "system";
}

function parseThemePreference(value: string | null): ThemePreference {
  return isThemePreference(value) ? value : "dark";
}

export function readThemePreference(): ThemePreference {
  try {
    return parseThemePreference(window.localStorage.getItem(themeKey));
  } catch {
    return "dark";
  }
}

function stopFollowingSystem(): void {
  if (systemQuery && systemListener) systemQuery.removeEventListener("change", systemListener);
  systemQuery = null;
  systemListener = null;
}

/** CSS reads `data-theme="light"` on the root; dark leaves it unset. */
export function applyThemePreference(preference: ThemePreference): void {
  stopFollowingSystem();
  const root = document.documentElement;
  if (preference === "system") {
    const query = window.matchMedia(lightQuery);
    const apply = () => {
      if (query.matches) root.dataset.theme = "light";
      else delete root.dataset.theme;
    };
    apply();
    systemQuery = query;
    systemListener = apply;
    query.addEventListener("change", apply);
    return;
  }
  if (preference === "light") root.dataset.theme = "light";
  else delete root.dataset.theme;
}

export function writeThemePreference(preference: ThemePreference): void {
  try {
    window.localStorage.setItem(themeKey, preference);
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
  applyThemePreference(preference);
}
