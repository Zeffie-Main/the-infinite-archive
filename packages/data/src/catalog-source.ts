export const SCRYFALL_CATALOG_PROVIDER = "scryfall";
export const SCRYFALL_ALL_CARDS_FEED = "all_cards";
// v11: reversible cards resolve their Oracle identity from agreeing faces, so
// existing snapshots must be re-normalized instead of reused.
export const SCRYFALL_CATALOG_SOURCE_SCHEMA = "scryfall-card-object-v11";

export function knownNormalizationVersion(value: string, prefix: string, current: string, minimum = 1): boolean {
  if (!value.startsWith(prefix) || !current.startsWith(prefix)) return false;
  const version = value.slice(prefix.length);
  const latest = current.slice(prefix.length);
  return (
    /^[1-9][0-9]*$/.test(version) &&
    /^[1-9][0-9]*$/.test(latest) &&
    Number.isSafeInteger(Number(version)) &&
    Number.isSafeInteger(Number(latest)) &&
    Number(version) >= minimum &&
    Number(version) <= Number(latest)
  );
}
