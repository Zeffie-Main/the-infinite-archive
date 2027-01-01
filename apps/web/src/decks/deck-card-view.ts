export type DeckCardView = "columns" | "list" | "stacks";

/** A wishlist remembers its view apart from the decks and starts with full cards. */
const views = {
  deck: { key: "mtg-tool.deck-card-view.v1", first: "list" },
  wishlist: { key: "mtg-tool.wishlist-card-view.v1", first: "columns" },
} as const;

export function readDeckCardView(of: keyof typeof views = "deck"): DeckCardView {
  const { key, first } = views[of];
  try {
    const saved = window.localStorage.getItem(key);
    return saved === "list" || saved === "columns" || saved === "stacks" ? saved : first;
  } catch {
    return first;
  }
}

export function writeDeckCardView(view: DeckCardView, of: keyof typeof views = "deck"): void {
  try {
    window.localStorage.setItem(views[of].key, view);
  } catch {
    /* The selected view still works for this session when storage is unavailable. */
  }
}
