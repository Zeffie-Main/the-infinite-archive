declare module "*/deck-kit/lib/search.mjs" {
  export function budgetStatus(price: number | null | undefined, budget: number): "within" | "over" | "unknown";
}
