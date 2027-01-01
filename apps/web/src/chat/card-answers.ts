import { collectionPrintingCountsSchema } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { formatMoney } from "../shared/formatting.js";
import type { ChatAnswer, ChatBlock, ChatCard, ChatContext, ChatTableRow } from "./answer-types.js";
import { type CardDescription, readCardDescription, singularSubtype } from "./card-description.js";
import type { CardRef, ChatIntent } from "./intent.js";
import {
  type OwnedCounts,
  isExactMatch,
  loadChatCard,
  readOwnedCounts,
  readOwnedSearchBinders,
  resolveCardDetailed,
  searchCardMatches,
  searchDescribedCards,
  searchOwnedDescriptions,
} from "./resolve-card.js";

function textAnswer(text: string, about?: ChatCard[]): ChatAnswer {
  return { blocks: [{ kind: "text", text }], ...(about ? { about } : {}) };
}

function noMatchAnswer(text: string): ChatAnswer {
  return { blocks: [{ kind: "text", text }], foundNothing: true };
}

function idRef(card: ChatCard): CardRef {
  return {
    by: "id",
    oracleId: card.oracleId,
    name: card.name,
    ...(card.printingId ? { printingId: card.printingId } : {}),
    ...(card.finish ? { finish: card.finish } : {}),
  };
}

function missingAnswer(ref: CardRef, missing: string): ChatAnswer {
  return ref.by === "last" || ref.by === "result"
    ? textAnswer("Which card do you mean?")
    : noMatchAnswer(`No card matches “${missing}”.`);
}

function ambiguousAnswer(choices: ChatCard[], more: number, intentFor: (card: ChatCard) => ChatIntent): ChatAnswer {
  const extra =
    more > 0
      ? ` ${more.toLocaleString("en-US")} more ${more === 1 ? "matches" : "match"}, so type more of the name if it isn't here.`
      : "";
  return {
    blocks: [
      { kind: "text", text: `Which card do you mean?${extra}` },
      {
        kind: "choices",
        choices: choices.map((card) => ({ label: card.name, intent: intentFor(card) })),
      },
    ],
  };
}

function unexpectedCountsResponse(): Error {
  return new Error("The local service returned an unexpected printing counts response.");
}

function parseOwnedCountsBatch(oracleIds: readonly string[], body: unknown): Map<string, OwnedCounts> {
  const results =
    body && typeof body === "object" && !Array.isArray(body) ? (body as { results?: unknown }).results : undefined;
  if (!Array.isArray(results) || results.length !== oracleIds.length) throw unexpectedCountsResponse();
  const requested = new Set(oracleIds);
  const parsed = new Map<string, OwnedCounts>();
  for (const row of results) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw unexpectedCountsResponse();
    const { oracleId, counts } = row as { oracleId?: unknown; counts?: unknown };
    if (typeof oracleId !== "string" || !requested.has(oracleId) || parsed.has(oracleId)) {
      throw unexpectedCountsResponse();
    }
    parsed.set(oracleId, parseWire(collectionPrintingCountsSchema, { counts }).counts);
  }
  if (parsed.size !== requested.size) throw unexpectedCountsResponse();
  return parsed;
}

async function readOwnedCountsBatch(
  oracleIds: readonly string[],
  signal: AbortSignal,
): Promise<Map<string, OwnedCounts>> {
  const body = await readApiJson<unknown>(
    `/api/collection/printing-counts?oracleIds=${encodeURIComponent(oracleIds.join(","))}`,
    { signal },
  );
  return parseOwnedCountsBatch(oracleIds, body);
}

function holderRows(counts: OwnedCounts): ChatTableRow[] {
  const totals = new Map<string, { label: string; quantity: number }>();
  for (const count of counts) {
    for (const holder of count.holders) {
      const key =
        holder.kind === "deck"
          ? `deck:${holder.deckId}`
          : `binder:${holder.collectionId ?? ""}:${holder.displayName ?? ""}`;
      const label = holder.displayName ?? "Collection";
      const current = totals.get(key);
      if (current) current.quantity += holder.quantity;
      else totals.set(key, { label, quantity: holder.quantity });
    }
  }
  return [...totals.values()].map(({ label, quantity }) => ({
    label,
    value: `${quantity.toLocaleString("en-US")} ${quantity === 1 ? "copy" : "copies"}`,
  }));
}

async function answerDescription(
  description: CardDescription,
  owned: boolean,
  signal: AbortSignal,
): Promise<ChatAnswer> {
  const { filters, name, refine } = description;
  const binders = owned ? await readOwnedSearchBinders(signal) : null;
  const search = (query: string, extra: typeof filters = []) =>
    binders
      ? searchOwnedDescriptions(binders, query, [...filters, ...extra], signal)
      : searchDescribedCards(query, [...filters, ...extra], signal, 0, 8);
  let { label, unread } = description;
  let page;
  let fullyRead = false;
  if (refine) {
    const subtype = singularSubtype(refine);
    const attempts = [
      { query: "", extra: [{ kind: "type-line", value: subtype }] as const, label: `type "${subtype}"` },
      { query: "", extra: [{ kind: "oracle-text", value: refine }] as const, label: `rules text says "${refine}"` },
      { query: refine, extra: [], label: `name matches "${refine}"` },
    ];
    for (const attempt of attempts) {
      const match = await search(attempt.query, [...attempt.extra]);
      if (match.cards.length) {
        label += ` · ${attempt.label}`;
        page = match;
        break;
      }
    }
    if (!page) {
      // A real card type that finds nothing here is the answer, not an unread word.
      const isType = await searchDescribedCards("", [{ kind: "type-line", value: subtype }], signal, 0, 1);
      if (isType.cards.length) {
        page = { ...isType, cards: [], totalCards: 0 };
        fullyRead = !unread;
        label += ` · type "${subtype}"`;
      } else unread = [refine, unread].filter(Boolean).join(" ");
    }
  }
  page ??= await search(name);
  const shown = page.cards;
  const countBatch =
    owned && shown.length > 1
      ? readOwnedCountsBatch(
          shown.map((match) => match.oracleId),
          signal,
        )
      : null;
  const unused: ChatBlock[] = unread ? [{ kind: "text", text: `Not used: "${unread}"` }] : [];
  const built = await Promise.all(
    shown.map(async (match) => {
      const result = await loadChatCard(match.oracleId, signal, {
        name: match.canonicalName,
        printingId: match.priceMatch?.printingId ?? match.printingId,
        finish: match.priceMatch?.finish,
        ...(countBatch ? { counts: countBatch.then((byOracle) => byOracle.get(match.oracleId)!) } : {}),
      });
      if (!result || !match.priceMatch) return result;
      const { printingId, finish, amount } = match.priceMatch;
      return { ...result, amount, card: { ...result.card, printingId, finish, price: formatMoney(amount, "USD") } };
    }),
  );
  const cards = built.flatMap((item) => (item ? [item.card] : []));
  if (!cards.length) {
    const answer = noMatchAnswer(`No card matches ${label}.`);
    // Every word was understood, so the local AI has nothing to read better.
    if (fullyRead) delete answer.foundNothing;
    answer.blocks.push(...unused);
    return answer;
  }
  return {
    blocks: [
      { kind: "text", text: label },
      ...unused,
      {
        kind: "cards",
        cards,
        more: page.totalCards === null ? null : Math.max(0, page.totalCards - shown.length),
        search: true,
      },
    ],
  };
}

export async function answerFind(
  intent: Extract<ChatIntent, { kind: "find" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  // A model-supplied name can match exactly even when its price is outside the requested range.
  if (intent.description?.filters.length && intent.description.name)
    return answerDescription(intent.description, intent.owned, context.signal);
  const query = intent.query.trim();
  const search = (term: string) => searchCardMatches(term, context.signal, { owned: intent.owned, limit: 100 });
  const description = intent.description === undefined ? readCardDescription(query) : intent.description;
  let matches = query ? await search(query) : [];
  if (description?.filters.length && !matches.some((match) => isExactMatch(match, query))) {
    if (intent.owned && query) {
      const named = await searchCardMatches(query, context.signal, { limit: 100 });
      if (named.some((match) => isExactMatch(match, query))) return noMatchAnswer(`No card matches “${query}”.`);
    }
    return answerDescription(description, intent.owned, context.signal);
  }
  if (matches.length === 0 && /s$/iu.test(query) && query.length > 1) {
    matches = await search(query.slice(0, -1).trim());
  }
  const truncated = matches.length >= 100;
  const seen = new Set<string>();
  matches = matches.filter((match) => {
    if (seen.has(match.oracleId)) return false;
    seen.add(match.oracleId);
    return true;
  });
  if (matches.length === 0) return noMatchAnswer(`No card matches “${query || intent.query}”.`);
  const shown = matches.slice(0, 8);
  const built = await Promise.all(
    shown.map((match) => loadChatCard(match.oracleId, context.signal, { name: match.canonicalName })),
  );
  const cards = built.flatMap((item) => (item ? [item.card] : []));
  if (cards.length === 0) return noMatchAnswer(`No card matches “${query || intent.query}”.`);
  return {
    blocks: [
      { kind: "cards", cards, more: truncated ? null : Math.max(0, matches.length - shown.length), search: true },
    ],
  };
}

export async function answerOpen(
  intent: Extract<ChatIntent, { kind: "open" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  const result = await resolveCardDetailed(intent.card, context);
  // "Show me dragons" names a kind of card, not one card.
  const plural = intent.card.by === "name" ? /^(.+)s$/iu.exec(intent.card.name.trim())?.[1] : undefined;
  if ("choices" in result) {
    if (
      plural &&
      !result.choices.some((card) => card.name.toLowerCase().split(/[ ,]/u)[0] === `${plural.toLowerCase()}s`)
    )
      return answerFind({ kind: "find", query: plural, owned: false }, context);
    return ambiguousAnswer(result.choices, result.more, (card) => ({ ...intent, card: idRef(card) }));
  }
  if ("missing" in result) {
    if (intent.card.by === "name") return answerFind({ kind: "find", query: intent.card.name, owned: false }, context);
    return missingAnswer(intent.card, result.missing);
  }
  return { blocks: [{ kind: "cards", cards: [result.card.card], more: 0 }] };
}

export async function answerOwned(
  intent: Extract<ChatIntent, { kind: "owned" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  const result = await resolveCardDetailed(intent.card, context, intent.phrase);
  if ("choices" in result) {
    if (intent.card.by === "name" && readCardDescription(intent.card.name).filters.length)
      return answerFind({ kind: "find", query: intent.card.name, owned: true }, context);
    return ambiguousAnswer(result.choices, result.more, (card) => ({ ...intent, card: idRef(card) }));
  }
  if ("missing" in result) {
    if (intent.card.by === "name") {
      const description = readCardDescription(intent.card.name);
      if (description.filters.length) return answerDescription(description, true, context.signal);
    }
    return missingAnswer(intent.card, intent.phrase ?? result.missing);
  }
  const { card } = result.card;
  const counts = result.card.counts ?? (await readOwnedCounts(card.oracleId, context.signal));
  const total = counts.reduce((sum, row) => sum + row.quantity, 0);
  if (total === 0) return textAnswer(`You don't own ${card.name}.`, [card]);
  const blocks: ChatBlock[] = [
    {
      kind: "text",
      text: `You own ${total.toLocaleString("en-US")} ${total === 1 ? "copy" : "copies"} of ${card.name}.`,
    },
  ];
  const rows = holderRows(counts);
  if (rows.length > 0) blocks.push({ kind: "table", caption: "Where", rows });
  return { blocks, about: [card] };
}

export async function answerCardPrice(
  intent: Extract<ChatIntent, { kind: "cardPrice" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  const result = await resolveCardDetailed(intent.card, context, intent.phrase);
  if ("choices" in result) {
    return ambiguousAnswer(result.choices, result.more, (card) => ({ ...intent, card: idRef(card) }));
  }
  if ("missing" in result) return missingAnswer(intent.card, intent.phrase ?? result.missing);
  const { card } = result.card;
  if (!card.price) return textAnswer(`No current price for ${card.name}.`, [card]);
  return { blocks: [{ kind: "cards", cards: [card], more: 0 }] };
}

const DECIMAL_SCALE = 100_000_000n;

function decimalUnits(value: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{1,8}))?$/u.exec(value.trim());
  if (!match) return null;
  return BigInt(match[1]!) * DECIMAL_SCALE + BigInt((match[2] ?? "").padEnd(8, "0"));
}

function unitsToDecimal(units: bigint): string {
  const whole = units / DECIMAL_SCALE;
  const fraction = (units % DECIMAL_SCALE).toString().padStart(8, "0").replace(/0+$/u, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

function compareAnswer(
  cardA: ChatCard,
  amountA: string | null,
  cardB: ChatCard,
  amountB: string | null,
  pick: "both" | "cheaper" | "dearer",
): ChatAnswer {
  const valueA = amountA === null ? null : decimalUnits(amountA);
  const valueB = amountB === null ? null : decimalUnits(amountB);
  const knownA = amountA !== null && valueA !== null;
  const knownB = amountB !== null && valueB !== null;
  const rows: ChatTableRow[] = [
    { label: cardA.name, value: knownA ? formatMoney(amountA, "USD") : "No price", card: cardA },
    { label: cardB.name, value: knownB ? formatMoney(amountB, "USD") : "No price", card: cardB },
  ];
  const blocks: ChatBlock[] = [{ kind: "table", caption: "Price comparison", rows }];
  let sentence: string;
  if (knownA && knownB) {
    if (valueA === valueB) sentence = "They cost the same.";
    else {
      const cheaper = valueA < valueB ? cardA : cardB;
      const dearer = valueA < valueB ? cardB : cardA;
      const difference = valueA < valueB ? valueB - valueA : valueA - valueB;
      const amountText = formatMoney(unitsToDecimal(difference), "USD");
      sentence =
        pick === "dearer" ? `${dearer.name} costs ${amountText} more.` : `${cheaper.name} costs ${amountText} less.`;
    }
  } else if (!knownA && !knownB) {
    sentence = `No current price for ${cardA.name} or ${cardB.name}.`;
  } else {
    sentence = `No current price for ${knownA ? cardB.name : cardA.name}.`;
  }
  blocks.push({ kind: "text", text: sentence });
  return {
    blocks,
    compared: [
      { card: cardA, amount: amountA },
      { card: cardB, amount: amountB },
    ],
  };
}

export async function answerCompare(
  intent: Extract<ChatIntent, { kind: "compare" }>,
  context: ChatContext,
): Promise<ChatAnswer> {
  if (intent.cards === null) {
    if (!context.compared) return textAnswer("Which two cards should I compare?");
    const [left, right] = context.compared;
    return compareAnswer(left.card, left.amount, right.card, right.amount, intent.pick);
  }
  const [refA, refB] = intent.cards;
  const [resultA, resultB] = await Promise.all([
    resolveCardDetailed(refA, context),
    resolveCardDetailed(refB, context),
  ]);
  if ("choices" in resultA) {
    return ambiguousAnswer(resultA.choices, resultA.more, (card) => ({ ...intent, cards: [idRef(card), refB] }));
  }
  if ("choices" in resultB) {
    return ambiguousAnswer(resultB.choices, resultB.more, (card) => ({ ...intent, cards: [refA, idRef(card)] }));
  }
  if ("missing" in resultA) return missingAnswer(refA, resultA.missing);
  if ("missing" in resultB) return missingAnswer(refB, resultB.missing);
  return compareAnswer(resultA.card.card, resultA.card.amount, resultB.card.card, resultB.card.amount, intent.pick);
}

export function answerHelp(): ChatAnswer {
  return {
    blocks: [
      { kind: "text", text: "Ask me about your cards, decks, binders and wishlists." },
      {
        kind: "choices",
        choices: [
          {
            label: "Find Sol Ring",
            intent: { kind: "find", query: "Sol Ring", owned: false },
          },
          {
            label: "How much is Sol Ring?",
            intent: { kind: "cardPrice", card: { by: "name", name: "Sol Ring" } },
          },
          {
            label: "What does it still need?",
            intent: { kind: "facts", about: "needs", of: { kind: "open" } },
          },
          {
            label: "Wishlist Sol Ring",
            intent: {
              kind: "change",
              target: { kind: "wishlist", name: null },
              changes: [{ op: "add", card: { by: "name", name: "Sol Ring" }, count: 1 }],
            },
          },
          {
            label: "Add Sol Ring to this deck",
            intent: {
              kind: "change",
              target: { kind: "deck", name: null },
              changes: [{ op: "add", card: { by: "name", name: "Sol Ring" }, count: 1 }],
            },
          },
          {
            label: "Build a dragon deck",
            intent: { kind: "build", request: "Build a dragon deck" },
          },
        ],
      },
    ],
  };
}

export function answerUnclear(intent: Extract<ChatIntent, { kind: "unclear" }>): ChatAnswer {
  if (intent.reason === "what") {
    const blocks: ChatBlock[] = [
      { kind: "text", text: "I can only help with your cards, decks, binders and wishlists." },
    ];
    const text = intent.text.trim();
    const wordCount = text ? text.split(/\s+/u).filter(Boolean).length : 0;
    if (wordCount >= 1 && wordCount <= 5) {
      blocks.push({
        kind: "choices",
        choices: [
          {
            label: `Search cards for “${text}”`,
            intent: { kind: "find", query: text, owned: false },
          },
        ],
      });
    }
    return { blocks };
  }
  if (intent.reason === "which-list")
    return textAnswer("Put the list name in quotes, or say “this deck” or “this wishlist” for the one you have open.");
  if (intent.reason === "which-card") return textAnswer("Which card do you mean?");
  if (intent.reason === "one-at-a-time") return textAnswer("One change at a time, please.");
  return textAnswer("Please use the buttons on the review card.");
}

export function answerRefuse(intent: Extract<ChatIntent, { kind: "refuse" }>): ChatAnswer {
  if (intent.reason === "unowned")
    return textAnswer("I can search your collection or the whole catalog, but I can't filter out cards you own yet.");
  if (intent.reason === "web") {
    return textAnswer("I can't look things up online. I only know what is in your archive.");
  }
  if (intent.reason === "no-results") return textAnswer("I don't have game results for your decks.");
  if (intent.reason === "delete-list") {
    return textAnswer("I can't delete a deck, wishlist or binder. Use its own menu for that.");
  }
  return textAnswer("I can't change binders here. Open the binder to do that.");
}
