import {
  type CatalogSearchMatch,
  type DatabaseConnection,
  getPrintingBrowser,
  readOwnedCountsByOracle,
  searchCatalog,
} from "@mtg-tool/data";
import { budgetStatus } from "../../../../packages/deck-kit/lib/search.mjs";
import { withAddPrinting } from "./default-printing.js";

export type ConstructionPool = { kind: "none" } | { kind: "all" } | { kind: "binder"; namespace: string; name: string };
type ConstructionBudgetStatus = "within" | "over" | "unknown" | "none";

const candidateBound = 40;
const resultLimit = 20;

/** Copies per Oracle ID in the pool, or undefined for "none". */
function ownedCounts(catalog: DatabaseConnection, pool: ConstructionPool, oracleIds: readonly string[]) {
  if (pool.kind === "none") return undefined;
  return {
    counts: readOwnedCountsByOracle(catalog, oracleIds, pool.kind === "binder" ? pool.namespace : undefined),
    label: pool.kind === "binder" ? pool.name : "every binder",
  };
}

function usdPrice(catalog: DatabaseConnection, match: CatalogSearchMatch, now: string): string | null {
  const printingId = match.preview?.printingId ?? match.printingId;
  const browser = getPrintingBrowser(catalog, printingId ? { printingId } : { oracleId: match.oracleId }, {
    exactPrintingOnly: Boolean(printingId),
    ...(printingId ? { languages: [] } : {}),
    ...(printingId && match.defaultFinish ? { finishes: [match.defaultFinish] } : {}),
    now,
  });
  const variant =
    browser.state === "resolved"
      ? browser.variants.find((candidate) => candidate.eligible && candidate.comparisonPrice.state === "known")
      : undefined;
  return variant?.comparisonPrice.state === "known" ? variant.comparisonPrice.amount : null;
}

const budgetRank = { within: 0, over: 1, unknown: 2, none: 2 } as const;

export function constructionSearch(
  catalog: DatabaseConnection,
  options: {
    query: string;
    pool: ConstructionPool;
    budget?: number;
    sort: "name" | "owned-budget";
    now: string;
    collectionOnly?: boolean;
  },
) {
  // shortcut: ranks only the top-N name matches, upgrade when search moves server-side to kit predicates
  const matches = searchCatalog(catalog, options.query, {
    limit: candidateBound,
    ...(options.collectionOnly ? { collectionOnly: true } : {}),
  });
  const owned = ownedCounts(
    catalog,
    options.pool,
    matches.map((match) => match.oracleId),
  );
  const rows = matches.map((match) => {
    const amount = usdPrice(catalog, match, options.now);
    const price =
      amount === null ? ({ state: "unknown" } as const) : ({ state: "known", amount, currency: "USD" } as const);
    const status: ConstructionBudgetStatus =
      options.budget === undefined ? "none" : budgetStatus(amount === null ? null : Number(amount), options.budget);
    const ownedInPool = owned ? (owned.counts.get(match.oracleId) ?? 0) : null;
    const matchedBecause = [
      match.matchKind === "primary"
        ? `name contains "${options.query}"`
        : `${match.matchKind === "face" ? "face" : "printed"} name "${match.matchedName}" contains "${options.query}"`,
    ];
    if (owned) matchedBecause.push(`owned ${ownedInPool} in ${owned.label}`);
    if (status === "within") matchedBecause.push(`within $${options.budget} budget`);
    else if (status === "over") matchedBecause.push(`over $${options.budget} budget`);
    else if (status === "unknown") matchedBecause.push("price unknown");
    return { ...match, ownedInPool, price, budgetStatus: status, matchedBecause };
  });
  if (options.sort === "owned-budget") {
    rows.sort(
      (a, b) =>
        Number(!(a.ownedInPool && a.ownedInPool > 0)) - Number(!(b.ownedInPool && b.ownedInPool > 0)) ||
        (options.budget === undefined
          ? Number(a.price.state === "unknown") - Number(b.price.state === "unknown")
          : budgetRank[a.budgetStatus] - budgetRank[b.budgetStatus]) ||
        a.canonicalName.localeCompare(b.canonicalName, "en", { sensitivity: "base" }),
    );
  }
  return { query: options.query, matches: withAddPrinting(catalog, rows.slice(0, resultLimit)) };
}
