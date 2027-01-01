import {
  canonicalNamedCollectionNameKey,
  type Finish,
  normalizeCatalogName,
  type WishlistItem,
  type WishlistResponse,
  type WishlistSummary,
  wishlistResponseSchema,
} from "@mtg-tool/shared";
import { ApiError, parseWire, writeApiJson } from "../api/client.js";
import { wishlistHash } from "../navigation.js";
import { wishlistUrl } from "../wishlist/wishlist-session.js";
import {
  type AddWantResult,
  type UndoWantAction,
  addWant,
  messageOf,
  notifyWishlistSaved,
  readList,
  readLists,
  undoWant,
  wishlistNameMaxLength,
} from "../wishlist/wishlist-writes.js";
import type { ChatAnswer, ChatCard, ChatContext } from "./answer-types.js";
import type { CardRef, ChatChange, ChatIntent } from "./intent.js";
import { resolveCard } from "./resolve-card.js";

const UNKNOWN_WRITE = "I can't tell if that was saved. Check the wishlist.";
const STALE_UNDO = "The wishlist changed since, so nothing was undone.";
const STALE_REVIEW = "The wishlist changed since. Ask again.";

function messageAnswer(text: string): ChatAnswer {
  return { blocks: [{ kind: "text", text }] };
}

function isKnownWriteError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status > 0;
}

function failureAnswer(error: unknown): ChatAnswer {
  if (!isKnownWriteError(error)) return messageAnswer(UNKNOWN_WRITE);
  return messageAnswer(`Nothing was changed. ${messageOf(error)}`);
}

function cleanWishlistName(value: string): string {
  const trimmed = value.trim().normalize("NFC");
  if (!trimmed) return "";
  return [...trimmed].slice(0, wishlistNameMaxLength).join("");
}

function cardIdRef(card: ChatCard): CardRef {
  return {
    by: "id",
    oracleId: card.oracleId,
    name: card.name,
    ...(card.printingId ? { printingId: card.printingId } : {}),
    ...(card.finish ? { finish: card.finish } : {}),
  };
}

function phraseMatchesCard(phrase: string | undefined, cardName: string): boolean {
  if (!phrase?.trim()) return false;
  const target = normalizeCatalogName(phrase);
  if (!target) return false;
  return [cardName, ...cardName.split(" // ")].some((name) => normalizeCatalogName(name) === target);
}

type ResolvedChange = { change: ChatChange; card: ChatCard; count: number | null };

async function resolveChanges(
  changes: readonly ChatChange[],
  wishlistName: string,
  context: ChatContext,
): Promise<{ ok: true; resolved: ResolvedChange[] } | { ok: false; answer: ChatAnswer }> {
  const resolved: ResolvedChange[] = [];
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index]!;
    const result = await resolveCard(change.card, context, change.phrase);
    if ("choices" in result) {
      const choices = result.choices.map((card) => {
        const next = changes.map((entry, at) => (at === index ? { ...entry, card: cardIdRef(card) } : entry));
        const intent: ChatIntent = {
          kind: "change",
          target: { kind: "wishlist", name: wishlistName },
          changes: next,
        };
        return { label: card.name, intent };
      });
      const extra =
        result.more > 0
          ? ` ${result.more.toLocaleString("en-US")} more ${result.more === 1 ? "matches" : "match"}, so type more of the name if it isn't here.`
          : "";
      return {
        ok: false,
        answer: {
          blocks: [
            { kind: "text", text: `Which card do you mean?${extra}` },
            { kind: "choices", choices },
          ],
        },
      };
    }
    if ("missing" in result) {
      if (change.card.by === "last" || change.card.by === "result")
        return { ok: false, answer: messageAnswer("Which card do you mean?") };
      return {
        ok: false,
        answer: { ...messageAnswer(`No card matches “${result.missing}”.`), foundNothing: true },
      };
    }
    const count = phraseMatchesCard(change.phrase, result.card.name) ? 1 : change.count;
    resolved.push({ change, card: result.card, count });
  }
  return { ok: true, resolved };
}

function pickWishlist(
  wishlists: readonly WishlistSummary[],
  context: ChatContext,
  intentFor: (wishlist: WishlistSummary) => ChatIntent,
): { wishlist: WishlistSummary } | { answer: ChatAnswer } {
  if (wishlists.length === 0) {
    return {
      answer: {
        blocks: [
          { kind: "text", text: "You have no wishlist yet." },
          {
            kind: "choices",
            choices: [{ label: "Make a wishlist called Wishlist", intent: { kind: "makeWishlist", name: "Wishlist" } }],
          },
        ],
      },
    };
  }
  const place = context.place;
  if (place?.kind === "wishlist") {
    const open = wishlists.find((wishlist) => wishlist.wishlistId === place.wishlistId);
    if (open) return { wishlist: open };
  }
  if (wishlists.length === 1) return { wishlist: wishlists[0]! };
  return {
    answer: {
      blocks: [
        { kind: "text", text: "Which wishlist?" },
        {
          kind: "choices",
          choices: wishlists.slice(0, 8).map((wishlist) => ({ label: wishlist.name, intent: intentFor(wishlist) })),
        },
      ],
    },
  };
}

function addSentence(result: AddWantResult, card: ChatCard): string {
  if (result.previousQuantity !== null)
    return `“${result.added.name}” is already on “${result.list.name}”. Quantity is now ${result.added.quantity}.`;
  const name = result.added.quantity > 1 ? `${result.added.quantity} × ${result.added.name}` : result.added.name;
  const price = card.price ? ` (${card.price})` : "";
  return `Added ${name}${price} to the wishlist ${result.list.name}.`;
}

type AddAction = {
  kind: "add";
  oracleId: string;
  printingId: string | null;
  finish: Finish | null;
  quantity: number;
  card: ChatCard;
  name: string;
};

type EditAction = {
  kind: "edit";
  itemId: string;
  quantity: number;
  card: ChatCard;
  name: string;
  /** Set means a lower quantity; remove means copies taken off an entry. */
  reason: "set" | "remove";
  removed: number;
};

type DeleteAction = {
  kind: "delete";
  itemId: string;
  card: ChatCard;
  label: string;
};

type WishlistAction = AddAction | EditAction | DeleteAction;

type PlannedRow = {
  delta: string;
  label: string;
  card: ChatCard;
  action: WishlistAction;
};

type PendingChange =
  | { kind: "review"; row: PlannedRow }
  | { kind: "immediate"; action: AddAction; card: ChatCard; reviewDelta: string }
  | { kind: "noop"; text: string };

function sameOracle(item: WishlistItem, oracleId: string): boolean {
  return item.oracleId === oracleId;
}

function multiplePrintingsAnswer(wishlistName: string, printings: number, cardName: string): ChatAnswer {
  return messageAnswer(
    `${wishlistName} has ${printings === 2 ? "two" : printings} printings of ${cardName}. Change them in the wishlist.`,
  );
}

function printingLabel(item: WishlistItem, list: WishlistResponse): string {
  const label = item.printingId ? list.printingLabels[item.printingId] : undefined;
  if (label) return `${label.setCode.toUpperCase()} ${label.collectorNumber}`;
  return item.printingId ?? "any printing";
}

function rowCard(card: ChatCard, item: WishlistItem, multiple: boolean): ChatCard {
  if (!multiple) return card;
  const next: ChatCard = { ...card };
  if (item.printingId) next.printingId = item.printingId;
  else delete next.printingId;
  if (item.finish) next.finish = item.finish;
  else delete next.finish;
  return next;
}

function addActionFor(change: ChatChange, card: ChatCard, quantity: number, existing?: WishlistItem): AddAction {
  const ref = change.card;
  const printingId =
    existing !== undefined ? existing.printingId : ref.by === "id" && ref.printingId ? ref.printingId : null;
  const finish =
    existing !== undefined ? existing.finish : ref.by === "id" && ref.printingId ? (ref.finish ?? null) : null;
  return {
    kind: "add",
    oracleId: card.oracleId,
    printingId,
    finish,
    quantity,
    card,
    name: card.name,
  };
}

function writeFailureText(applied: readonly string[], notChanged: readonly string[], error: unknown): string {
  const known = isKnownWriteError(error);
  const notAdded =
    notChanged.length > 0 && (notChanged.length > 1 || applied.length > 0)
      ? `${notChanged.map((name) => `${name} was not added`).join(". ")}. `
      : "";
  if (applied.length === 0) {
    if (!known) return notChanged.length > 1 ? `${notAdded}${UNKNOWN_WRITE}` : UNKNOWN_WRITE;
    return notChanged.length > 1
      ? `Nothing was changed. ${notAdded}${messageOf(error)}`
      : `Nothing was changed. ${messageOf(error)}`;
  }
  const prefix = `${applied.join(" ")} ${notAdded}`;
  return known ? `${prefix}${messageOf(error)}` : `${prefix}${UNKNOWN_WRITE}`;
}

async function editWantQuantity(
  wishlistId: string,
  itemId: string,
  quantity: number,
  from: WishlistResponse,
  context: ChatContext,
): Promise<WishlistResponse> {
  const saved = parseWire(
    wishlistResponseSchema,
    await writeApiJson(`${wishlistUrl(wishlistId)}/items/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      writeToken: context.writeToken,
      signal: context.signal,
      body: {
        expectedRevision: from.revision,
        expectedCatalogReview: from.catalogReview,
        quantity,
      },
    }),
  );
  notifyWishlistSaved();
  return saved;
}

async function deleteWantItem(
  wishlistId: string,
  itemId: string,
  from: WishlistResponse,
  context: ChatContext,
): Promise<WishlistResponse> {
  const saved = parseWire(
    wishlistResponseSchema,
    await writeApiJson(`${wishlistUrl(wishlistId)}/items/${encodeURIComponent(itemId)}`, {
      method: "DELETE",
      writeToken: context.writeToken,
      signal: context.signal,
      body: { expectedRevision: from.revision, expectedCatalogReview: from.catalogReview },
    }),
  );
  notifyWishlistSaved();
  return saved;
}

function actionSentence(action: WishlistAction, wishlistName: string, added?: AddWantResult): string {
  if (action.kind === "add") return addSentence(added!, action.card);
  if (action.kind === "delete") return `Removed ${action.label} from ${wishlistName}.`;
  if (action.reason === "set") return `Set ${action.name} to ${action.quantity} on ${wishlistName}.`;
  return `Removed ${action.removed} ${action.name} from ${wishlistName}. Quantity is now ${action.quantity}.`;
}

function undoTells(actions: readonly UndoWantAction[], context: ChatContext): () => Promise<ChatAnswer> {
  return async () => {
    let current: WishlistResponse | null = null;
    for (const original of [...actions].reverse()) {
      const action =
        current === null ? original : { ...original, revision: current.revision, catalogReview: current.catalogReview };
      try {
        current = await undoWant(action, { writeToken: context.writeToken, signal: context.signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) return messageAnswer(STALE_UNDO);
        return failureAnswer(error);
      }
    }
    return messageAnswer("Undone.");
  };
}

async function runImmediate(
  actions: readonly AddAction[],
  wishlistId: string,
  initial: WishlistResponse,
  context: ChatContext,
): Promise<ChatAnswer> {
  let current = initial;
  const sentences: string[] = [];
  const undoActions: UndoWantAction[] = [];
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index]!;
    try {
      const result = await addWant({
        wishlistId,
        oracleId: action.oracleId,
        printingId: action.printingId,
        finish: action.finish,
        quantity: action.quantity,
        writeToken: context.writeToken,
        before: current,
        signal: context.signal,
      });
      current = result.list;
      sentences.push(addSentence(result, action.card));
      undoActions.push(result.undo);
    } catch (error) {
      const notChanged = actions.slice(index).map((entry) => entry.name);
      if (sentences.length === 0) return messageAnswer(writeFailureText([], notChanged, error));
      const text = writeFailureText(sentences, notChanged, error);
      const blocks: ChatAnswer["blocks"] = [{ kind: "text", text }];
      if (isKnownWriteError(error) && undoActions.length > 0)
        blocks.push({ kind: "undo", run: undoTells(undoActions, context) });
      if (undoActions.length > 0) blocks.push({ kind: "link", label: "Open wishlist", hash: wishlistHash(wishlistId) });
      return { blocks };
    }
  }
  const blocks: ChatAnswer["blocks"] = [{ kind: "text", text: sentences.join(" ") }];
  if (undoActions.length > 0) blocks.push({ kind: "undo", run: undoTells(undoActions, context) });
  blocks.push({ kind: "link", label: "Open wishlist", hash: wishlistHash(wishlistId) });
  return { blocks };
}

export async function changeWishlist(
  target: { wishlistId: string; name: string } | null,
  changes: ChatChange[],
  context: ChatContext,
): Promise<ChatAnswer> {
  let wishlistId: string;
  let wishlistName: string;
  if (target) {
    wishlistId = target.wishlistId;
    wishlistName = target.name;
  } else {
    const index = await readLists(context.signal);
    const picked = pickWishlist(index.wishlists, context, (wishlist) => ({
      kind: "change",
      target: { kind: "wishlist", name: wishlist.name },
      changes,
    }));
    if ("answer" in picked) return picked.answer;
    wishlistId = picked.wishlist.wishlistId;
    wishlistName = picked.wishlist.name;
  }

  const resolved = await resolveChanges(changes, wishlistName, context);
  if (!resolved.ok) return resolved.answer;

  const list = await readList(wishlistId, context.signal);
  wishlistName = list.name;

  const pending: PendingChange[] = [];
  for (const entry of resolved.resolved) {
    const { change, card } = entry;
    if (change.op === "add") {
      const quantity = entry.count ?? 1;
      pending.push({
        kind: "immediate",
        action: addActionFor(change, card, quantity),
        card,
        reviewDelta: `+${quantity}`,
      });
      continue;
    }
    const rows = list.items.filter((item) => sameOracle(item, card.oracleId));
    if (change.op === "set") {
      const wanted = entry.count ?? 1;
      if (rows.length > 1) return multiplePrintingsAnswer(wishlistName, rows.length, card.name);
      if (rows.length === 0) {
        pending.push({
          kind: "immediate",
          action: addActionFor(change, card, wanted),
          card,
          reviewDelta: `+${wanted}`,
        });
        continue;
      }
      const row = rows[0]!;
      if (wanted === row.quantity) {
        pending.push({ kind: "noop", text: `${card.name} is already at ${row.quantity} on ${wishlistName}.` });
      } else if (wanted > row.quantity) {
        pending.push({
          kind: "immediate",
          action: addActionFor(change, card, wanted - row.quantity, row),
          card,
          reviewDelta: `${row.quantity} → ${wanted}`,
        });
      } else {
        const action: EditAction = {
          kind: "edit",
          itemId: row.itemId,
          quantity: wanted,
          card,
          name: card.name,
          reason: "set",
          removed: row.quantity - wanted,
        };
        pending.push({
          kind: "review",
          row: { delta: `${row.quantity} → ${wanted}`, label: card.name, card, action },
        });
      }
      continue;
    }
    if (rows.length === 0) return messageAnswer(`${card.name} isn't on ${wishlistName}.`);
    const multiple = rows.length > 1;
    if (multiple && entry.count !== null) {
      const total = rows.reduce((sum, row) => sum + row.quantity, 0);
      if (entry.count < total) return multiplePrintingsAnswer(wishlistName, rows.length, card.name);
    }
    for (const row of rows) {
      const label = multiple ? `${card.name} (${printingLabel(row, list)})` : card.name;
      const shownCard = rowCard(card, row, multiple);
      const count = entry.count;
      if (count === null || count >= row.quantity) {
        const action: DeleteAction = { kind: "delete", itemId: row.itemId, card: shownCard, label };
        pending.push({
          kind: "review",
          row: { delta: `−${row.quantity}`, label, card: shownCard, action },
        });
      } else {
        const action: EditAction = {
          kind: "edit",
          itemId: row.itemId,
          quantity: row.quantity - count,
          card: shownCard,
          name: card.name,
          reason: "remove",
          removed: count,
        };
        pending.push({
          kind: "review",
          row: { delta: `−${count}`, label, card: shownCard, action },
        });
      }
    }
  }

  const hasReview = pending.some((entry) => entry.kind === "review");
  if (hasReview) {
    const plannedRows: PlannedRow[] = pending.flatMap((entry) => {
      if (entry.kind === "review") return [entry.row];
      if (entry.kind === "immediate")
        return [
          {
            delta: entry.reviewDelta,
            label: entry.card.name,
            card: entry.card,
            action: entry.action,
          },
        ];
      return [];
    });
    const snapshotRevision = list.revision;
    const run = async (): Promise<ChatAnswer> => {
      let fresh: WishlistResponse;
      try {
        fresh = await readList(wishlistId, context.signal);
      } catch (error) {
        return messageAnswer(`Nothing was changed. ${messageOf(error)}`);
      }
      if (fresh.revision !== snapshotRevision) return messageAnswer(STALE_REVIEW);
      let current = fresh;
      const sentences: string[] = [];
      for (let index = 0; index < plannedRows.length; index += 1) {
        const planned = plannedRows[index]!;
        try {
          const { action } = planned;
          if (action.kind === "add") {
            const result = await addWant({
              wishlistId,
              oracleId: action.oracleId,
              printingId: action.printingId,
              finish: action.finish,
              quantity: action.quantity,
              writeToken: context.writeToken,
              before: current,
              signal: context.signal,
            });
            current = result.list;
            sentences.push(actionSentence(action, wishlistName, result));
          } else if (action.kind === "edit") {
            current = await editWantQuantity(wishlistId, action.itemId, action.quantity, current, context);
            sentences.push(actionSentence(action, wishlistName));
          } else {
            current = await deleteWantItem(wishlistId, action.itemId, current, context);
            sentences.push(actionSentence(action, wishlistName));
          }
        } catch (error) {
          if (sentences.length === 0) return failureAnswer(error);
          const unknown = !isKnownWriteError(error);
          const text = unknown
            ? `${sentences.join(" ")} ${UNKNOWN_WRITE}`
            : `${sentences.join(" ")} ${plannedRows[index]!.label} was not changed. ${messageOf(error)}`;
          return messageAnswer(text);
        }
      }
      return messageAnswer(sentences.join(" "));
    };
    return {
      blocks: [
        {
          kind: "review",
          title: `Change ${wishlistName}?`,
          rows: plannedRows.map((row) => ({ delta: row.delta, label: row.label, card: row.card })),
          notes: [],
          confirm: "Change wishlist",
          run,
        },
      ],
    };
  }

  const immediate = pending.filter((entry) => entry.kind === "immediate").map((entry) => entry.action);
  if (immediate.length === 0) {
    const noop = pending.flatMap((entry) => (entry.kind === "noop" ? [entry.text] : []));
    return messageAnswer(noop.join(" ") || "Nothing to change.");
  }
  return runImmediate(immediate, wishlistId, list, context);
}

export async function makeWishlist(name: string, context: ChatContext): Promise<ChatAnswer> {
  const cleaned = cleanWishlistName(name);
  if (!cleaned) return messageAnswer("What should it be called?");
  const index = await readLists(context.signal);
  let created: WishlistResponse;
  try {
    created = parseWire(
      wishlistResponseSchema,
      await writeApiJson("/api/wishlists", {
        method: "POST",
        writeToken: context.writeToken,
        signal: context.signal,
        body: { name: cleaned, expectedCatalogReview: index.catalogReview },
      }),
    );
  } catch (error) {
    return failureAnswer(error);
  }
  notifyWishlistSaved();
  return {
    blocks: [
      { kind: "text", text: `Made the wishlist ${created.name}.` },
      { kind: "link", label: "Open wishlist", hash: wishlistHash(created.wishlistId) },
    ],
  };
}

export async function renameWishlist(from: string | null, to: string, context: ChatContext): Promise<ChatAnswer> {
  const cleaned = cleanWishlistName(to);
  if (!cleaned) return messageAnswer("What should it be called?");
  const index = await readLists(context.signal);
  let target: WishlistSummary | undefined;
  if (from === null) {
    const picked = pickWishlist(index.wishlists, context, (wishlist) => ({
      kind: "renameWishlist",
      from: wishlist.name,
      to,
    }));
    if ("answer" in picked) return picked.answer;
    target = picked.wishlist;
  } else {
    const key = canonicalNamedCollectionNameKey(from);
    const matches = index.wishlists.filter((wishlist) => canonicalNamedCollectionNameKey(wishlist.name) === key);
    if (matches.length === 0) return messageAnswer(`I can't find a wishlist called ${from}.`);
    if (matches.length > 1)
      return messageAnswer(
        `You have ${matches.length === 2 ? "two" : matches.length} wishlists called ${from}. Open the one you mean.`,
      );
    target = matches[0]!;
  }
  const oldName = target.name;
  const wishlistId = target.wishlistId;
  if (canonicalNamedCollectionNameKey(oldName) === canonicalNamedCollectionNameKey(cleaned))
    return messageAnswer(`It's already called ${oldName}.`);
  let saved: WishlistResponse;
  try {
    saved = parseWire(
      wishlistResponseSchema,
      await writeApiJson(wishlistUrl(wishlistId), {
        method: "PATCH",
        writeToken: context.writeToken,
        signal: context.signal,
        body: { name: cleaned, expectedRevision: target.revision, expectedCatalogReview: index.catalogReview },
      }),
    );
  } catch (error) {
    return failureAnswer(error);
  }
  notifyWishlistSaved();
  const revision = saved.revision;
  const catalogReview = saved.catalogReview;
  return {
    blocks: [
      { kind: "text", text: `Renamed ${oldName} to ${saved.name}.` },
      {
        kind: "undo",
        run: async () => {
          try {
            await parseWire(
              wishlistResponseSchema,
              await writeApiJson(wishlistUrl(wishlistId), {
                method: "PATCH",
                writeToken: context.writeToken,
                signal: context.signal,
                body: { name: oldName, expectedRevision: revision, expectedCatalogReview: catalogReview },
              }),
            );
          } catch (error) {
            if (error instanceof ApiError && error.status === 409) return messageAnswer(STALE_UNDO);
            return failureAnswer(error);
          }
          notifyWishlistSaved();
          return messageAnswer("Undone.");
        },
      },
    ],
  };
}
