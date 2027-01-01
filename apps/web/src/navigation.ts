const settingsSections = [
  "display",
  "cards-and-decks",
  "local-ai",
  "card-data",
  "backups",
  "collection-images",
  "storage",
  "rules",
  "about",
] as const;
export type SettingsSection = (typeof settingsSections)[number];

export function parseSettingsSection(hash: string): SettingsSection | null {
  const [view, section] = hash.replace(/^#/, "").split(/[/?]/);
  if (view !== "settings") return null;
  return settingsSections.find((item) => item === section) ?? "display";
}

type CollectionRouteScope = "overview" | "main" | "named" | "new" | "decks";

export type RuleBookTarget =
  | { kind: "topic"; number: string }
  | { kind: "rule"; number: string }
  | { kind: "glossary"; term?: string };

export type AppRoute =
  | { view: "home" }
  | { view: "cards"; oracleId?: string; selectedPrintingId?: string; printingId?: string }
  | {
      view: "collection";
      /**
       * `overview` is the default Collection landing. `main` is the legacy
       * primary collection (and the only holder of the old explicit lot URL).
       * `named` addresses one separate physical collection by its public UUID.
       */
      scope: CollectionRouteScope;
      collectionId?: string;
      lotId?: string;
    }
  | {
      view: "decks";
      deckId?: string;
      /** A read-only precon opened from the Explore section, not a saved deck. */
      preconId?: string;
      explore?: true;
      printingId?: string;
      entryId?: string;
      fromCollection?: true;
    }
  | { view: "wishlist"; wishlistId?: string; printingId?: string; entryId?: string }
  | { view: "rule-book"; target?: RuleBookTarget }
  | { view: "trades"; tradeId?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function decoded(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const result = decodeURIComponent(value);
    // Public identities are canonical lowercase UUIDs; normalize so a route the
    // user typed in another case still matches the served collectionId.
    return UUID.test(result) ? result.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** Precon IDs are pinned projection slugs, not UUIDs, so they only need safe decoding. */
function decodedText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return decodeURIComponent(value) || undefined;
  } catch {
    return undefined;
  }
}

export function parseAppRoute(hash: string): AppRoute {
  const [path = "", query = ""] = hash.replace(/^#/, "").split("?", 2);
  const parts = path.split("/").filter(Boolean);
  // Home is the launch screen: the bare route and any unknown top-level hash
  // land there instead of silently opening a different screen.
  if (parts.length === 0) return { view: "home" };
  if (parts[0] === "collection") {
    if (parts[1] === "named") {
      // Canonical lowercase: the public contract normalizes UUID case, and the
      // runtime collectionId must match the requested public UUID exactly.
      const collectionId = decoded(parts[2])?.toLowerCase();
      // An unknown/malformed scoped identifier stays on the overview rather than
      // silently resolving to the primary collection.
      if (!collectionId) return { view: "collection", scope: "overview" };
      const lotId = parts[3] === "lot" ? decoded(parts[4]) : undefined;
      return { view: "collection", scope: "named", collectionId, ...(lotId ? { lotId } : {}) };
    }
    if (parts[1] === "main") {
      const lotId = parts[2] === "lot" ? decoded(parts[3]) : undefined;
      return { view: "collection", scope: "main", ...(lotId ? { lotId } : {}) };
    }
    if (parts[1] === "new") return { view: "collection", scope: "new" };
    if (parts[1] === "decks") return { view: "collection", scope: "decks" };
    // Legacy explicit Main-lot URL: `#collection/lot/:lotId` keeps the primary
    // collection meaning it always had.
    if (parts[1] === "lot") {
      const lotId = decoded(parts[2]);
      return lotId ? { view: "collection", scope: "main", lotId } : { view: "collection", scope: "overview" };
    }
    return { view: "collection", scope: "overview" };
  }
  if (parts[0] === "wishlist") {
    const wishlistId = decoded(parts[1]);
    const printingId = wishlistId && parts[2] === "printing" ? decoded(parts[3]) : undefined;
    const entryId = printingId ? decoded(new URLSearchParams(query).get("entry") ?? undefined) : undefined;
    return {
      view: "wishlist",
      ...(wishlistId ? { wishlistId } : {}),
      ...(printingId ? { printingId, ...(entryId ? { entryId } : {}) } : {}),
    };
  }
  if (parts[0] === "trades") {
    const tradeId = decoded(parts[1]);
    return tradeId ? { view: "trades", tradeId } : { view: "trades" };
  }
  if (parts[0] === "decks") {
    // Parsed before the saved-deck branch: "explore" is not a deck UUID and must
    // never be silently dropped.
    if (parts[1] === "explore") {
      const preconId = decodedText(parts[2]);
      const printingId = preconId && parts[3] === "printing" ? decoded(parts[4]) : undefined;
      const entryId = printingId ? decoded(new URLSearchParams(query).get("entry") ?? undefined) : undefined;
      return preconId
        ? { view: "decks", preconId, ...(printingId ? { printingId, ...(entryId ? { entryId } : {}) } : {}) }
        : { view: "decks", explore: true };
    }
    const deckId = decoded(parts[1]);
    const params = new URLSearchParams(query);
    const fromCollection = params.get("from") === "collection";
    const printingId = deckId && parts[2] === "printing" ? decoded(parts[3]) : undefined;
    const entryId = printingId ? decoded(params.get("entry") ?? undefined) : undefined;
    const origin = fromCollection ? { fromCollection: true as const } : {};
    return printingId
      ? { view: "decks", deckId, printingId, ...(entryId ? { entryId } : {}), ...origin }
      : deckId
        ? { view: "decks", deckId, ...origin }
        : { view: "decks" };
  }
  if (parts[0] === "rule-book") {
    const target = decodedText(parts[1]);
    if (target === "glossary") {
      const term = decodedText(parts[2]);
      return { view: "rule-book", target: { kind: "glossary", ...(term ? { term } : {}) } };
    }
    if (target && /^\d{3}\.\d+[a-z]*$/.test(target))
      return { view: "rule-book", target: { kind: "rule", number: target } };
    if (target && /^\d{3}$/.test(target)) return { view: "rule-book", target: { kind: "topic", number: target } };
    return { view: "rule-book" };
  }
  if (parts[0] === "cards" && parts[1] === "card") {
    const oracleId = decoded(parts[2]);
    if (!oracleId) return { view: "cards" };
    const selectedPrintingId = decoded(new URLSearchParams(query).get("printing") ?? undefined);
    return { view: "cards", oracleId, ...(selectedPrintingId ? { selectedPrintingId } : {}) };
  }
  const printingId = parts[0] === "cards" && parts[1] === "printing" ? decoded(parts[2]) : undefined;
  if (printingId) return { view: "cards", printingId };
  // A malformed card detail keeps the Cards screen; any other top-level hash is
  // unknown and belongs on Home.
  return parts[0] === "cards" ? { view: "cards" } : { view: "home" };
}

export const cardHash = (oracleId: string, printingId?: string) =>
  `#cards/card/${encodeURIComponent(oracleId)}${printingId ? `?printing=${encodeURIComponent(printingId)}` : ""}`;
export const cardPrintingHash = (printingId: string) => `#cards/printing/${encodeURIComponent(printingId)}`;
export const collectionOverviewHash = () => "#collection";
/** The Collections overview's Decks sub-view, retained across reloads and deep links. */
export const collectionDecksHash = () => "#collection/decks";
export const collectionMainHash = () => "#collection/main";
/** Legacy explicit Main-lot URL, retained for existing links and reloads. */
export const collectionLotHash = (lotId: string) => `#collection/lot/${encodeURIComponent(lotId)}`;
export const collectionMainLotHash = (lotId: string) => `#collection/main/lot/${encodeURIComponent(lotId)}`;
export const namedCollectionHash = (collectionId: string) => `#collection/named/${encodeURIComponent(collectionId)}`;
export const namedCollectionLotHash = (collectionId: string, lotId: string) =>
  `${namedCollectionHash(collectionId)}/lot/${encodeURIComponent(lotId)}`;
export const wishlistHash = (wishlistId: string) => `#wishlist/${encodeURIComponent(wishlistId)}`;
export const ruleBookHash = () => "#rule-book";
export const ruleBookGlossaryHash = (term?: string) =>
  term ? `#rule-book/glossary/${encodeURIComponent(term)}` : "#rule-book/glossary";
export const ruleBookTopicHash = (number: string) => `#rule-book/${encodeURIComponent(number)}`;
export const ruleBookRuleHash = (number: string) => `#rule-book/${encodeURIComponent(number)}`;
export const tradesHash = () => "#trades";
export const tradeHash = (tradeId: string) => `#trades/${encodeURIComponent(tradeId)}`;
/** One wanted card's details over the still-open wishlist. */
export const wishlistPrintingHash = (wishlistId: string, printingId: string, entryId?: string) =>
  `${wishlistHash(wishlistId)}/printing/${encodeURIComponent(printingId)}${entryId ? `?entry=${encodeURIComponent(entryId)}` : ""}`;

export const deckHash = (deckId: string) => `#decks/${encodeURIComponent(deckId)}`;
/** A pinned precon opened read-only from the Decks Explore section. */
export const preconExploreHash = (preconId?: string) =>
  preconId ? `#decks/explore/${encodeURIComponent(preconId)}` : "#decks/explore";
/** One precon card's details over the still-open precon. */
export const preconPrintingHash = (preconId: string, printingId: string, entryId?: string) =>
  `${preconExploreHash(preconId)}/printing/${encodeURIComponent(printingId)}${entryId ? `?entry=${encodeURIComponent(entryId)}` : ""}`;
/** A deck opened from Collections > Decks; its Back returns to that tab. */
export const collectionDeckHash = (deckId: string) => `${deckHash(deckId)}?from=collection`;
export const deckPrintingHash = (deckId: string, printingId: string, entryId?: string, fromCollection = false) => {
  const query = new URLSearchParams();
  if (entryId) query.set("entry", entryId);
  if (fromCollection) query.set("from", "collection");
  const search = query.toString();
  return `${deckHash(deckId)}/printing/${encodeURIComponent(printingId)}${search ? `?${search}` : ""}`;
};

/** A screen holding unsaved work: it can stop the shell routing to a new hash (it puts the address back itself) and ask before other leaves. */
type LeaveGuard = { vetoHashChange(event: HashChangeEvent): boolean; ask(action: () => void): boolean };
let leaveGuard: LeaveGuard | null = null;
export function setLeaveGuard(guard: LeaveGuard | null) {
  leaveGuard = guard;
}
/** The shell asks this before it routes: window listeners run in registration order, so the screen cannot rely on running first. */
export const hashChangeVetoed = (event: HashChangeEvent) => leaveGuard?.vetoHashChange(event) ?? false;
/** True when a dirty draft took over: it runs `action` once the user approves. A clean draft returns false and the caller leaves at once. */
export const askBeforeLeaving = (action: () => void) => leaveGuard?.ask(action) ?? false;
