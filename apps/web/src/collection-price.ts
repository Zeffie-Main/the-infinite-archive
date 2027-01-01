export type CollectionComparisonPrice =
  | { state: "known"; amount: string; currency: string; observedAt: string }
  | { state: "unknown"; reason: string; observedAt: string }
  | { state: "missing" };

export function currentCollectionPriceAmount(price: CollectionComparisonPrice | undefined): string {
  if (!price || price.state === "missing") return "Unknown";
  if (price.state === "unknown") return "Unavailable";

  const numeric = Number(price.amount);
  return Number.isFinite(numeric)
    ? new Intl.NumberFormat("en-US", { style: "currency", currency: price.currency }).format(numeric)
    : `${price.amount} ${price.currency}`;
}

export function currentCollectionPriceLabel(price: CollectionComparisonPrice | undefined): string {
  if (!price || price.state === "missing") return "Current price unknown";
  if (price.state === "unknown") return "Current price unavailable";
  return `Current: ${currentCollectionPriceAmount(price)}`;
}
