export const printingLanguageKey = "mtg-tool.printing-languages.v1";

/** Other-language printings stay out of the deck printing picker unless the user turns them on. */
export function readPrintingLanguagePreference(): boolean {
  try {
    return window.localStorage.getItem(printingLanguageKey) === "on";
  } catch {
    return false;
  }
}

export function writePrintingLanguagePreference(show: boolean): void {
  try {
    window.localStorage.setItem(printingLanguageKey, show ? "on" : "off");
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
}
