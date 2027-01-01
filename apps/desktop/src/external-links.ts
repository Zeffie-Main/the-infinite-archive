export function isExternalBrowserUrl(target: string): boolean {
  return URL.parse(target)?.protocol === "https:";
}
