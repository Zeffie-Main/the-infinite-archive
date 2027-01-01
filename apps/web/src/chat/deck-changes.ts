import {
  type DeckBoard,
  deckDocumentResponseSchema,
  type DeckEntry,
  deckListResponseSchema,
  normalizeCatalogName,
  paperRefusal,
} from "@mtg-tool/shared";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { requireBrowserResult } from "../cards/printing-wire.js";
import { addOrRaiseEntry, buildConstructionEntry, type ConstructionCard } from "../decks/construction-entry.js";
import { deckBoardLabels } from "../decks/deck-construction-search.js";
import { deckHash } from "../navigation.js";
import { formatMoney } from "../shared/formatting.js";
import type { ChatAnswer, ChatBlock, ChatCard, ChatContext } from "./answer-types.js";
import type { ChatChange } from "./intent.js";
import { resolveCard, searchCardMatches } from "./resolve-card.js";

type ResolvedChange = Pick<ChatChange, "op" | "count"> & {
  card: ConstructionCard;
  entryId: string;
  paperRefusal?: string | null;
};
type ChangeDelta = { oracleId: string; name: string; board: DeckBoard; quantity: number };
type Plan = { entries: DeckEntry[]; deltas: ChangeDelta[] } | { error: string };

const boards = ["mainboard", "sideboard", "maybeboard", "considering"] as const;
const quantityError = "Quantity must be between 1 and 10,000.";
const commanderError = "Change the commander in the deck itself.";
const changedSince = "The deck changed since. Ask again.";

export function planDeckChange(entries: readonly DeckEntry[], changes: readonly ResolvedChange[]): Plan {
  let next = [...entries];
  const deltas: ChangeDelta[] = [];
  for (const { op, card, count, entryId, paperRefusal } of changes) {
    const { oracleId, canonicalName: name } = card;
    const matches = next.filter((entry) => entry.identity.state === "known" && entry.identity.oracleId === oracleId);
    if (matches.some((entry) => entry.board === "commander")) return { error: commanderError };
    if (count !== null && (!Number.isInteger(count) || count < (op === "set" ? 0 : 1) || count > 10_000))
      return { error: quantityError };

    const existingBoard = boards.find((board) => matches.some((entry) => entry.board === board));
    const board = (op === "add" ? null : existingBoard) ?? "mainboard";
    const rows = matches.filter((entry) => entry.board === board);
    const total = rows.reduce((sum, row) => sum + row.quantity, 0);
    if (!total && (op === "remove" || (op === "set" && count === 0))) return { error: `${name} isn't in this deck.` };
    const quantity = op === "add" ? (count ?? 1) : op === "remove" ? -(count ?? total) : (count ?? 1) - total;
    if (quantity === 0) return { error: `There ${total === 1 ? "is" : "are"} already ${total} ${name}.` };
    if (total + quantity < 0)
      return { error: `There ${total === 1 ? "is" : "are"} only ${total} ${name} in this deck.` };

    if (quantity < 0) {
      let remaining = -quantity;
      const reductions = new Map<string, number>();
      const lastFirst = [...rows].reverse();
      for (const row of [
        ...lastFirst.filter((entry) => entry.printing.state === "unlocked"),
        ...lastFirst.filter((entry) => entry.printing.state !== "unlocked"),
      ]) {
        const taken = Math.min(row.quantity, remaining);
        reductions.set(row.entryId, row.quantity - taken);
        remaining -= taken;
        if (!remaining) break;
      }
      next = next.flatMap((entry) => {
        const quantity = reductions.get(entry.entryId);
        return quantity === undefined ? [entry] : quantity ? [{ ...entry, quantity }] : [];
      });
    } else {
      if (paperRefusal) return { error: paperRefusal };
      const first = rows[0];
      if (op === "set" && first) {
        if (first.quantity + quantity > 10_000) return { error: quantityError };
        next = next.map((entry) =>
          entry.entryId === first.entryId ? { ...entry, quantity: entry.quantity + quantity } : entry,
        );
      } else {
        const entry = buildConstructionEntry({ ...card, quantity }, board, entryId);
        const raised = addOrRaiseEntry(next, entry);
        if (raised.raised && raised.raised.quantity > 10_000) return { error: quantityError };
        next = raised.entries;
      }
    }
    const previous = deltas.find((delta) => delta.oracleId === oracleId && delta.board === board);
    if (previous) previous.quantity += quantity;
    else deltas.push({ oracleId, name, board, quantity });
  }
  const changed = deltas.filter((delta) => delta.quantity !== 0);
  return changed.length ? { entries: next, deltas: changed } : { error: "That wouldn't change the deck." };
}

const say = (text: string): ChatAnswer => ({ blocks: [{ kind: "text", text }] });
const signedQuantity = (quantity: number) => `${quantity < 0 ? "−" : "+"}${Math.abs(quantity)}`;
const priceInCents = (price: string | undefined) => {
  if (!price || !/^\$\d[\d,]*\.\d{2}$/u.test(price)) return null;
  const cents = Number(price.replace(/[^0-9]/gu, ""));
  return Number.isSafeInteger(cents) ? cents : null;
};

async function prepareChange(
  change: ChatChange,
  context: ChatContext,
): Promise<
  | { chatCard: ChatCard; resolved: ResolvedChange }
  | { error: string; missing?: true }
  | { choices: ChatCard[]; more: number }
> {
  const result = await resolveCard(change.card, context, change.phrase);
  if ("missing" in result) return { error: `No card matches “${result.missing}”.`, missing: true };
  if ("choices" in result) return result;
  const chatCard = result.card;
  const canRaise = change.op === "add" || (change.op === "set" && change.count !== 0);
  const lookup = change.card.by === "name" ? change.card.name : chatCard.name;
  const phrase = change.phrase;
  const fullNameMatches = phrase
    ? (await searchCardMatches(phrase, context.signal)).find(
        (match) =>
          match.oracleId === chatCard.oracleId &&
          [match.canonicalName, match.matchedName, ...match.canonicalName.split(" // ")].some(
            (name) => normalizeCatalogName(name) === normalizeCatalogName(phrase),
          ),
      )
    : undefined;
  const selected = canRaise
    ? (fullNameMatches ??
      (await searchCardMatches(lookup, context.signal)).find((match) => match.oracleId === chatCard.oracleId) ??
      (await searchCardMatches(chatCard.name, context.signal)).find((match) => match.oracleId === chatCard.oracleId))
    : undefined;
  const card = selected ?? { oracleId: chatCard.oracleId, canonicalName: chatCard.name };
  let refusal: string | undefined;
  if (canRaise) {
    const printing = selected?.addPrinting?.printingId ?? selected?.preview?.printingId ?? selected?.printingId;
    const result = requireBrowserResult(
      await readApiJson(`/api/cards/printings?oracleId=${encodeURIComponent(chatCard.oracleId)}&scope=oracle`, {
        signal: context.signal,
      }),
    );
    refusal =
      paperRefusal(result.card) ??
      paperRefusal(result.variants.find((variant) => variant.printingId === printing) ?? {}, "printing");
  }
  return {
    chatCard,
    resolved: {
      op: change.op,
      count: fullNameMatches ? 1 : change.count,
      entryId: crypto.randomUUID(),
      card,
      paperRefusal: refusal,
    },
  };
}

export async function changeDeck(
  target: { deckId: string; title: string } | null,
  changes: ChatChange[],
  context: ChatContext,
): Promise<ChatAnswer> {
  if (!target && context.place?.kind === "precon") return say("Add this precon to your decks first.");
  const deckId = target?.deckId ?? (context.place?.kind === "deck" ? context.place.deckId : null);
  if (!deckId) return say("Open a deck first, or name one.");
  if (changes.some(({ card }) => card.by === "name" && /^(?:(?:the|my) )?commander$/i.test(card.name)))
    return say(commanderError);
  const editor = context.deckEditor?.deckId === deckId ? context.deckEditor.actions.editFrom : null;
  const url = `/api/decks/${encodeURIComponent(deckId)}`;
  const saved = editor
    ? null
    : parseWire(deckDocumentResponseSchema, await readApiJson(url, { signal: context.signal }));
  const reviewed = editor ? editor.entries() : (saved?.document.version.entries ?? null);
  if (!reviewed) return say("This deck can't be edited right now.");
  const title =
    target?.title ??
    saved?.document.version.title ??
    parseWire(deckListResponseSchema, await readApiJson("/api/decks", { signal: context.signal })).decks.find(
      (deck) => deck.deckId === deckId,
    )?.title;
  const cards = new Map<string, ChatCard>();
  const resolved: ResolvedChange[] = [];
  for (const change of changes) {
    const result = await prepareChange(change, context);
    if ("choices" in result) {
      const more = result.more > 0 ? ` ${result.more} more match, so type more of the name if it isn't here.` : "";
      return {
        blocks: [
          { kind: "text", text: `Which card do you mean?${more}` },
          {
            kind: "choices",
            choices: result.choices.map(({ oracleId, name }) => ({
              label: name,
              intent: {
                kind: "change",
                target: { kind: "deck", name: target?.title ?? null },
                changes: changes.map((entry) =>
                  entry === change ? { ...entry, card: { by: "id", oracleId, name } } : entry,
                ),
              },
            })),
          },
        ],
      };
    }
    if ("error" in result) return result.missing ? { ...say(result.error), foundNothing: true } : say(result.error);
    cards.set(result.chatCard.oracleId, result.chatCard);
    resolved.push(result.resolved);
  }
  const plan = planDeckChange(reviewed, resolved);
  if ("error" in plan) return say(plan.error);

  const rows = plan.deltas.map(({ oracleId, name, board, quantity }) => ({
    delta: signedQuantity(quantity),
    label: board === "mainboard" ? name : `${name} (${deckBoardLabels[board]})`,
    card: cards.get(oracleId),
  }));
  const notes: string[] = [];
  let cents: number | null = 0;
  for (const { oracleId, quantity } of plan.deltas) {
    const price = priceInCents(cards.get(oracleId)?.price);
    cents = cents === null || price === null ? null : cents + quantity * price;
  }
  if (cents && Number.isSafeInteger(cents)) {
    notes.push(`Costs ${formatMoney(String(Math.abs(cents) / 100), "USD")} ${cents > 0 ? "more" : "less"}.`);
  }
  const done = `Done: ${plan.deltas.map(({ name, quantity }) => `${signedQuantity(quantity)} ${name}`).join(", ")}.`;
  const run = async (): Promise<ChatAnswer> => {
    if (editor) {
      const message = await editor.apply(reviewed, plan.entries, done);
      if (message !== done) return say(message);
      return say(
        `${done} ${
          editor.buildMode ? "It's in your draft. Press Save in the deck to keep it." : "You can undo it in the deck."
        }`,
      );
    }
    if (!saved) return say(changedSince);
    const { document, catalogReview } = saved;
    try {
      const receipt = parseWire(
        deckDocumentResponseSchema,
        await writeApiJson(`${url}/versions`, {
          method: "POST",
          writeToken: context.writeToken,
          body: {
            document: { ...document, version: { ...document.version, entries: plan.entries } },
            expectedActiveVersionId: document.version.versionId,
            expectedCatalogReview: catalogReview,
          },
        }),
      );
      if (
        receipt.document.deckId !== deckId ||
        receipt.document.version.previousVersionId !== document.version.versionId
      )
        throw new Error("The local service returned a receipt for another deck revision.");
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.message.startsWith("Deck changed "))
        return say(changedSince);
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408)
        return say(error.message);
      return say("I can't tell if that was saved. Open the deck to check.");
    }
    return {
      blocks: [
        { kind: "text", text: done },
        { kind: "link", label: "Open deck", hash: deckHash(deckId) },
      ],
    };
  };
  const review: ChatBlock = {
    kind: "review",
    title: title ? `Change ${title}?` : "Change this deck?",
    rows,
    notes,
    confirm: "Change deck",
    run,
  };
  return { blocks: [review], about: [...cards.values()] };
}
