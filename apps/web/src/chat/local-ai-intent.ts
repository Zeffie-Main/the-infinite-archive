import type { LocalAiAction } from "@mtg-tool/shared";
import { type Price, describeAiFind, readCardDescription } from "./card-description.js";
import type { CardRef, ChatIntent, ChatTarget, DeckFactKind, KnownNames } from "./intent.js";
import { cardReference, negatedOwnership } from "./read-text.js";

const nameLists = { deck: "decks", wishlist: "wishlists", binder: "binders" } as const;

const explicitOwnership =
  /\b(?:i\s+(?:already\s+)?own|owned|my\s+collection|show\s+(?:me\s+)?(?:all\s+)?my|(?:cards?|creatures?|lands?|artifacts?|enchantments?|instants?|sorceries|planeswalkers?)\s+i\s+(?:already\s+)?have)\b/iu;

function textPriceFilters(text: string): Price[] {
  return readCardDescription(text).filters.filter(
    (filter): filter is Price => filter.kind === "price" && filter.operator !== "eq",
  );
}

const factLabels: Record<DeckFactKind, (place: string) => string> = {
  list: (place) => `Cards in ${place}`,
  lands: (place) => `Lands in ${place}`,
  size: (place) => `Card count of ${place}`,
  ramp: (place) => `Mana ramp in ${place}`,
  draw: (place) => `Card draw in ${place}`,
  removal: (place) => `Removal in ${place}`,
  wipes: (place) => `Board wipes in ${place}`,
  legality: (place) => `Whether ${place} is legal`,
  bracket: (place) => `Bracket of ${place}`,
  mana: (place) => `Mana colors in ${place}`,
  needs: (place) => `What ${place} still needs`,
  upgrades: (place) => `Upgrades for ${place}`,
};

const priceLabels = {
  total: (place: string) => `Price of ${place}`,
  cards: (place: string) => `Most expensive cards in ${place}`,
  missing: (place: string) => `Cards without a price in ${place}`,
} as const;

function targetFrom(where: LocalAiAction["where"], name: LocalAiAction["name"], known: KnownNames): ChatTarget | null {
  if (where === null || where === "open") return { kind: "open" };
  if (name === null) return { kind: where, name: null };
  const match = known[nameLists[where]].find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return match === undefined ? null : { kind: where, name: match };
}

function placeLabel(target: ChatTarget): string {
  if (target.kind === "open") return "this list";
  return target.name ?? `the open ${target.kind}`;
}

function required(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function cardRef(name: string): CardRef {
  return { by: "name", name };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentions(text: string, name: string): boolean {
  if (!name) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, "iu").test(text);
}

function validChangeCount(count: number | null): boolean {
  return count === null || (Number.isInteger(count) && count >= 1 && count <= 10_000);
}

/** Turns a model-chosen action into the app's own intent; null means keep the usual unclear answer. */
export function intentFromAction(
  action: LocalAiAction,
  text: string,
  known: KnownNames,
  openWishlist: boolean,
): { intent: ChatIntent; label: string; ask: boolean } | null {
  const card = required(action.card);
  const card2 = required(action.card2);
  const name = required(action.name);

  const reference = card && !/["“”]/u.test(text) ? cardReference(card) : null;
  if (
    reference &&
    (!reference.ref || !mentions(text, card!) || !["open_card", "owned", "card_price"].includes(action.action))
  )
    return null;
  const subject = card ? (reference?.ref ?? cardRef(card)) : null;
  if (
    /\b(?:don't|don’t|do not|never)\b/iu.test(text) &&
    ["add", "remove", "set_count", "make_wishlist", "rename_wishlist", "build"].includes(action.action)
  )
    return null;

  switch (action.action) {
    case "find": {
      if (negatedOwnership.test(text)) return null;
      const owned = explicitOwnership.test(text);
      const prices = textPriceFilters(text);
      if (card && (owned || prices.length) && !mentions(text, card)) return null;
      const cardDescription = card ? readCardDescription(card) : null;
      const description =
        card && prices.length && cardDescription?.filters.length && !cardDescription.refine && !cardDescription.name
          ? readCardDescription(card, prices)
          : describeAiFind(action, card ?? "", prices);
      if (description.filters.length) {
        return {
          intent: { kind: "find", query: card ?? "", owned, description },
          label: description.label,
          ask: false,
        };
      }
      return card
        ? {
            intent: {
              kind: "find",
              query: card,
              owned,
              ...(cardDescription?.filters.length ? { description: null } : {}),
            },
            label: `Search cards for “${card}”`,
            ask: false,
          }
        : null;
    }
    case "open_card":
      return subject ? { intent: { kind: "open", card: subject }, label: `Show ${card}`, ask: false } : null;
    case "owned":
      return subject
        ? {
            intent: { kind: "owned", card: subject },
            label: reference ? `Ownership of ${card}` : `How many ${card} you own`,
            ask: false,
          }
        : null;
    case "card_price":
      return subject ? { intent: { kind: "cardPrice", card: subject }, label: `Price of ${card}`, ask: false } : null;
    case "compare":
      return card && card2
        ? {
            intent: { kind: "compare", cards: [cardRef(card), cardRef(card2)], pick: "both" },
            label: `Prices of ${card} and ${card2}`,
            ask: false,
          }
        : null;
    case "facts": {
      if (!action.topic) return null;
      const target = targetFrom(action.where, action.name, known);
      if (!target) return null;
      return {
        intent: { kind: "facts", about: action.topic, of: target },
        label: factLabels[action.topic](placeLabel(target)),
        ask: false,
      };
    }
    case "price": {
      if (!action.view) return null;
      const target = targetFrom(action.where, action.name, known);
      if (!target) return null;
      return {
        intent: { kind: "price", of: target, view: action.view },
        label: priceLabels[action.view](placeLabel(target)),
        ask: false,
      };
    }
    case "add":
    case "remove":
    case "set_count": {
      if (!card) return null;
      const zeroSet = action.action === "set_count" && action.count === 0;
      if (!zeroSet && !validChangeCount(action.count)) return null;
      const target = targetFrom(action.where, action.name, known);
      if (!target) return null;
      const place = placeLabel(target);
      if (action.action === "add") {
        const count = action.count ?? 1;
        if (count < 1) return null;
        const label = `Add ${count} ${card} to ${place}`;
        if (target.kind === "binder") return { intent: { kind: "refuse", reason: "binder-change" }, label, ask: false };
        return {
          intent: { kind: "change", target, changes: [{ op: "add", card: cardRef(card), count }] },
          label,
          ask: true,
        };
      }
      if (action.action === "remove") {
        const label =
          action.count === null ? `Remove ${card} from ${place}` : `Remove ${action.count} ${card} from ${place}`;
        if (target.kind === "binder") return { intent: { kind: "refuse", reason: "binder-change" }, label, ask: false };
        return {
          intent: {
            kind: "change",
            target,
            changes: [{ op: "remove", card: cardRef(card), count: action.count }],
          },
          label,
          ask: true,
        };
      }
      if (action.count === null) return null;
      const label = `Set ${card} to ${action.count} in ${place}`;
      if (target.kind === "binder") return { intent: { kind: "refuse", reason: "binder-change" }, label, ask: false };
      return {
        intent: {
          kind: "change",
          target,
          changes:
            action.count === 0
              ? [{ op: "remove", card: cardRef(card), count: null }]
              : [{ op: "set", card: cardRef(card), count: action.count }],
        },
        label,
        ask: true,
      };
    }
    case "make_wishlist":
      return name ? { intent: { kind: "makeWishlist", name }, label: `Make the wishlist “${name}”`, ask: true } : null;
    case "rename_wishlist": {
      if (!name) return null;
      const matches = known.wishlists.filter(
        (wishlist) => wishlist.toLowerCase() !== name.toLowerCase() && mentions(text, wishlist),
      );
      if (matches.length > 1) return null;
      if (matches.length === 0 && !openWishlist) return null;
      const from = matches.length === 1 ? matches[0]! : null;
      return {
        intent: { kind: "renameWishlist", from, to: name },
        label: from === null ? `Rename the open wishlist to “${name}”` : `Rename “${from}” to “${name}”`,
        ask: true,
      };
    }
    case "build":
      return { intent: { kind: "build", request: text }, label: "Build a deck from what I wrote", ask: true };
    case "help":
      return { intent: { kind: "help" }, label: "What I can do", ask: false };
    case "ask":
    case "refuse":
      return null;
  }
}
