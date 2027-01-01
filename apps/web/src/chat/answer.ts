import {
  answerCardPrice,
  answerCompare,
  answerFind,
  answerHelp,
  answerOpen,
  answerOwned,
  answerRefuse,
  answerUnclear,
} from "./card-answers.js";
import type { ChatAnswer, ChatContext } from "./answer-types.js";
import { answerBuild } from "./build-answers.js";
import { answerFacts, answerPrice, ownedSizeAnswer, resolveTarget } from "./deck-answers.js";
import { changeDeck } from "./deck-changes.js";
import type { ChatIntent } from "./intent.js";
import { changeWishlist, makeWishlist, renameWishlist } from "./wishlist-changes.js";

async function answerChange(
  { target, changes }: Extract<ChatIntent, { kind: "change" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  if (target.kind === "open" && !context.place)
    return { blocks: [{ kind: "text", text: "Open a deck or a wishlist first, or name one." }], foundNothing: true };
  // With no name, the wishlist half picks the open one, the only one, or asks.
  if (target.kind === "wishlist" && target.name === null) return changeWishlist(null, changes, context);
  if (target.kind === "deck" && target.name === null) return changeDeck(null, changes, context);
  const found = await resolveTarget(target, context);
  if (!found.ok) return found.answer;
  if (found.kind === "binder") return answerRefuse({ kind: "refuse", reason: "binder-change" });
  const name = target.kind === "open" ? null : target.name;
  if (found.kind === "wishlist")
    return changeWishlist(name === null ? null : { wishlistId: found.wishlistId, name }, changes, context);
  return changeDeck(
    name === null || found.kind === "precon" ? null : { deckId: found.deckId, title: name },
    changes,
    context,
  );
}

export async function answerChat(intent: ChatIntent, context: ChatContext): Promise<ChatAnswer> {
  switch (intent.kind) {
    case "find":
      return answerFind(intent, context);
    case "open":
      return answerOpen(intent, context);
    case "owned":
      return answerOwned(intent, context);
    case "ownedSize":
      return ownedSizeAnswer(context);
    case "cardPrice":
      // "How much is it?" with no card in the last answer means the deck, binder or wishlist on screen.
      if (intent.card.by === "last" && context.cards.length === 0 && context.place)
        return answerPrice({ kind: "price", of: { kind: "open" }, view: "total" }, context);
      return answerCardPrice(intent, context);
    case "compare":
      return answerCompare(intent, context);
    case "help":
      return answerHelp();
    case "unclear":
      return answerUnclear(intent);
    case "refuse":
      return answerRefuse(intent);
    case "facts":
      return answerFacts(intent, context);
    case "price":
      return answerPrice(intent, context);
    case "change":
      return answerChange(intent, context);
    case "makeWishlist":
      return makeWishlist(intent.name, context);
    case "renameWishlist":
      return renameWishlist(intent.from, intent.to, context);
    case "build":
      return answerBuild(intent, context);
  }
}
