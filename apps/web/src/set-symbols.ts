export function setSymbolUrl(setCode: string): string {
  return `/api/set-symbols/${encodeURIComponent(setCode.toLocaleLowerCase("en-US"))}`;
}

export type SetSymbolStatus = "loaded" | "failed";

// Per-session memory of symbols this browser has already fetched. A loaded code
// paints its icon on the first render instead of flashing the text fallback.
const setSymbolStatuses = new Map<string, SetSymbolStatus>();
const setSymbolLoads = new Set<string>();

export function setSymbolStatus(setCode: string): SetSymbolStatus | undefined {
  return setSymbolStatuses.get(setCode.toLocaleLowerCase("en-US"));
}

export function recordSetSymbol(setCode: string, status: SetSymbolStatus): void {
  setSymbolStatuses.set(setCode.toLocaleLowerCase("en-US"), status);
}

/** Start each deck set symbol once per session; the component reuses the browser cache. */
export function preloadSetSymbols(setCodes: Iterable<string>): void {
  for (const setCode of setCodes) {
    const key = setCode.toLocaleLowerCase("en-US");
    if (!key || setSymbolStatuses.has(key) || setSymbolLoads.has(key)) continue;
    setSymbolLoads.add(key);
    const image = new Image();
    const finish = (status: SetSymbolStatus) => {
      setSymbolLoads.delete(key);
      recordSetSymbol(key, status);
    };
    image.onload = () => finish(image.naturalWidth > 0 ? "loaded" : "failed");
    image.onerror = () => finish("failed");
    image.src = setSymbolUrl(key);
  }
}
