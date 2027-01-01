import type { Finish } from "@mtg-tool/shared";
import type { CardDescription } from "./card-description.js";

/** A card as the user wrote it, picked from the last list, or already identified. */
export type CardRef =
  | { by: "name"; name: string }
  | { by: "result"; position: number }
  | { by: "last" }
  | { by: "id"; oracleId: string; name: string; printingId?: string; finish?: Finish };

/** "open" is whatever the user has on screen. A null name means the open one, or a question when none is open. */
export type ChatTarget = { kind: "deck" | "wishlist" | "binder"; name: string | null } | { kind: "open" };

export type DeckFactKind =
  | "list"
  | "lands"
  | "size"
  | "ramp"
  | "draw"
  | "removal"
  | "wipes"
  | "legality"
  | "bracket"
  | "mana"
  | "needs"
  | "upgrades";

/** `phrase` is the words before a leading number was taken off, for cards such as "Seven Dwarves". */
export type ChatChange = { op: "add" | "remove" | "set"; card: CardRef; count: number | null; phrase?: string };

export type ChatIntent =
  | { kind: "find"; query: string; owned: boolean; description?: CardDescription | null }
  | { kind: "open"; card: CardRef }
  | { kind: "owned"; card: CardRef; phrase?: string }
  | { kind: "ownedSize" }
  | { kind: "facts"; about: DeckFactKind; of: ChatTarget }
  | { kind: "price"; of: ChatTarget; view: "total" | "cards" | "missing" }
  | { kind: "cardPrice"; card: CardRef; phrase?: string }
  | { kind: "compare"; cards: [CardRef, CardRef] | null; pick: "both" | "cheaper" | "dearer" }
  | { kind: "change"; target: ChatTarget; changes: ChatChange[] }
  | { kind: "makeWishlist"; name: string }
  | { kind: "renameWishlist"; from: string | null; to: string }
  | { kind: "build"; request: string; title?: string }
  | { kind: "help" }
  | { kind: "unclear"; reason: "what" | "which-card" | "one-at-a-time" | "which-list" | "use-buttons"; text: string }
  | { kind: "refuse"; reason: "web" | "no-results" | "binder-change" | "delete-list" | "unowned" };

/** Names the user can write without saying "wishlist", "deck" or "binder". */
export type KnownNames = { decks: readonly string[]; wishlists: readonly string[]; binders: readonly string[] };
