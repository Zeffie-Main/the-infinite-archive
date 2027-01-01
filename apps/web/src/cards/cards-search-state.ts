import type { CatalogFilter, SetMatch } from "../shared/types.js";

/** The Cards search, kept in the history entry so that Back after a reload on a card finds the same list. */
export type SavedSearch = {
  searchMode: "card" | "set";
  query: string;
  submittedQuery: string;
  catalogFilters: CatalogFilter[];
  groupPrintings: boolean;
  cardDirectorySort: "name" | "rarity" | "price";
  cardDirectoryDirection: "asc" | "desc";
  setPrintingSort?: "number" | "name" | "price";
  setPrintingDirection?: "asc" | "desc";
  selectedSet: SetMatch | null;
};

const emptySearch = (): SavedSearch => ({
  searchMode: "card",
  query: "",
  submittedQuery: "",
  catalogFilters: [],
  groupPrintings: true,
  cardDirectorySort: "name",
  cardDirectoryDirection: "asc",
  selectedSet: null,
});

export function isSetMatch(value: unknown): value is SetMatch {
  if (!value || typeof value !== "object") return false;
  const set = value as Partial<SetMatch>;
  return (
    typeof set.setCode === "string" &&
    typeof set.setName === "string" &&
    typeof set.printingCount === "number" &&
    Boolean(set.releasedAt)
  );
}

/** The last Cards search saved in the current history entry. */
export function savedCardsSearch(): SavedSearch | undefined {
  const state = window.history.state as { cardsSearch?: unknown } | null;
  const raw = state?.cardsSearch;
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Partial<SavedSearch>;
  return {
    searchMode: value.searchMode === "set" ? "set" : "card",
    query: typeof value.query === "string" ? value.query : "",
    submittedQuery: typeof value.submittedQuery === "string" ? value.submittedQuery : "",
    catalogFilters: Array.isArray(value.catalogFilters) ? (value.catalogFilters as CatalogFilter[]) : [],
    groupPrintings: typeof value.groupPrintings === "boolean" ? value.groupPrintings : true,
    cardDirectorySort:
      value.cardDirectorySort === "rarity" || value.cardDirectorySort === "price" ? value.cardDirectorySort : "name",
    cardDirectoryDirection: value.cardDirectoryDirection === "desc" ? "desc" : "asc",
    setPrintingSort:
      value.setPrintingSort === "number" || value.setPrintingSort === "name" || value.setPrintingSort === "price"
        ? value.setPrintingSort
        : undefined,
    setPrintingDirection:
      value.setPrintingDirection === "asc" || value.setPrintingDirection === "desc"
        ? value.setPrintingDirection
        : undefined,
    selectedSet: isSetMatch(value.selectedSet) ? value.selectedSet : null,
  };
}

export function sameCardsSearch(left: SavedSearch, right: SavedSearch): boolean {
  return (
    left.searchMode === right.searchMode &&
    left.query === right.query &&
    left.submittedQuery === right.submittedQuery &&
    JSON.stringify(left.catalogFilters) === JSON.stringify(right.catalogFilters) &&
    left.groupPrintings === right.groupPrintings &&
    left.cardDirectorySort === right.cardDirectorySort &&
    left.cardDirectoryDirection === right.cardDirectoryDirection &&
    left.setPrintingSort === right.setPrintingSort &&
    left.setPrintingDirection === right.setPrintingDirection &&
    JSON.stringify(left.selectedSet) === JSON.stringify(right.selectedSet)
  );
}

function openCards(next: SavedSearch): void {
  window.history.pushState({ ...window.history.state, cardsSearch: next, setStep: false }, "", "#cards");
  // pushState alone does not notify the shell, which renders the screen from the hashchange it receives.
  window.dispatchEvent(new Event("hashchange"));
}

/** Opens Cards with a card-name search already run in the existing search state. */
export function openCardsSearch(query: string): void {
  openCards({ ...emptySearch(), query, submittedQuery: query.trim() });
}

/** Opens Cards on its set list. */
export function openCardsSets(): void {
  openCards({ ...emptySearch(), searchMode: "set" });
}

/** Opens one set on Cards through the same saved search state. */
export function openCardsSet(set: SetMatch): void {
  openCards({ ...emptySearch(), searchMode: "set", selectedSet: set });
}
