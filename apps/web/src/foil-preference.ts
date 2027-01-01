export type FoilPreference = "full" | "dim" | "off";

const foilKey = "mtg-tool.foil.v1";
const foilShownKey = "mtg-tool.foil-shown.v1";

function parseFoilPreference(value: string | null): FoilPreference {
  return value === "full" || value === "dim" || value === "off" ? value : "full";
}

export function readFoilPreference(): FoilPreference {
  try {
    return parseFoilPreference(window.localStorage.getItem(foilKey));
  } catch {
    return "full";
  }
}

function readShownFoilPreference(): FoilPreference {
  try {
    return window.localStorage.getItem(foilShownKey) === "dim" ? "dim" : "full";
  } catch {
    return "full";
  }
}

/** CSS reads `data-foil="dim"` or `data-foil="off"` on the root; full leaves it unset. */
export function applyFoilPreference(preference: FoilPreference): void {
  if (preference === "full") delete document.documentElement.dataset.foil;
  else document.documentElement.dataset.foil = preference;
}

export function writeFoilPreference(preference: FoilPreference): void {
  try {
    window.localStorage.setItem(foilKey, preference);
    if (preference !== "off") window.localStorage.setItem(foilShownKey, preference);
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
  applyFoilPreference(preference);
}

/** Off restores the last shown level (full if none was stored). */
export function toggleFoil(): FoilPreference {
  const current = readFoilPreference();
  const next = current === "off" ? readShownFoilPreference() : "off";
  writeFoilPreference(next);
  return next;
}
