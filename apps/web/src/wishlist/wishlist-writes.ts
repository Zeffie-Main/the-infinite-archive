import {
  type Finish,
  type WishlistItem,
  type WishlistResponse,
  wishlistListResponseSchema,
  wishlistResponseSchema,
} from "@mtg-tool/shared";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { notifyCollectionPublicationChanged } from "../collection/collection-publication-signal.js";
import { wishlistUrl } from "./wishlist-session.js";

// The binder dialog's name field cap for the same wishlist records.
export const wishlistNameMaxLength = 100;

export type UndoWantAction =
  | {
      kind: "new";
      wishlistId: string;
      itemId: string;
      revision: number;
      catalogReview: WishlistResponse["catalogReview"];
    }
  | {
      kind: "existing";
      wishlistId: string;
      itemId: string;
      quantity: number;
      revision: number;
      catalogReview: WishlistResponse["catalogReview"];
    };

export type AddWantInput = {
  wishlistId: string;
  oracleId: string;
  printingId: string | null;
  finish: Finish | null;
  quantity: number;
  writeToken: string;
  before?: WishlistResponse;
  signal?: AbortSignal;
};

export type AddWantResult = {
  list: WishlistResponse;
  added: WishlistItem;
  previousQuantity: number | null;
  undo: UndoWantAction;
};

export const messageOf = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "The wishlist could not be saved.";

export const readLists = async (signal?: AbortSignal) =>
  parseWire(wishlistListResponseSchema, await readApiJson("/api/wishlists", signal ? { signal } : {}));
export const readList = async (wishlistId: string, signal?: AbortSignal) =>
  parseWire(wishlistResponseSchema, await readApiJson(wishlistUrl(wishlistId), signal ? { signal } : {}));

const sameWant = (item: WishlistItem, want: { oracleId: string; printingId: string | null; finish: Finish | null }) =>
  item.oracleId === want.oracleId && item.printingId === want.printingId && item.finish === want.finish;

/** Tells the open Wishlist screen and the chat's list reader to reread what changed. */
export function notifyWishlistSaved(): void {
  if (typeof window !== "undefined") notifyCollectionPublicationChanged();
}

export async function addWant(input: AddWantInput): Promise<AddWantResult> {
  const { wishlistId, oracleId, printingId, finish, quantity, writeToken, before, signal } = input;
  const list = before ?? (await readList(wishlistId, signal));
  const want = { oracleId, printingId, finish };
  const existing = list.items.find((item) => sameWant(item, want));
  const send = async (from: WishlistResponse) =>
    parseWire(
      wishlistResponseSchema,
      await writeApiJson(`${wishlistUrl(wishlistId)}/items`, {
        method: "POST",
        writeToken,
        ...(signal ? { signal } : {}),
        body: {
          expectedRevision: from.revision,
          expectedCatalogReview: from.catalogReview,
          oracleId,
          quantity,
          printingId,
          finish,
        },
      }),
    );
  let after: WishlistResponse;
  try {
    after = await send(list);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    const fresh = await readList(wishlistId, signal);
    // Only the review moved: another list's save did not change this list's revision.
    if (fresh.revision !== list.revision) throw error;
    after = await send(fresh);
  }
  const added = after.items.find((item) => sameWant(item, want));
  if (!added) throw new Error("The wishlist did not return the added card.");
  notifyWishlistSaved();
  return {
    list: after,
    added,
    previousQuantity: existing ? existing.quantity : null,
    undo: existing
      ? {
          kind: "existing",
          wishlistId,
          itemId: added.itemId,
          quantity: existing.quantity,
          revision: after.revision,
          catalogReview: after.catalogReview,
        }
      : {
          kind: "new",
          wishlistId,
          itemId: added.itemId,
          revision: after.revision,
          catalogReview: after.catalogReview,
        },
  };
}

export async function undoWant(
  action: UndoWantAction,
  options: { writeToken: string; signal?: AbortSignal },
): Promise<WishlistResponse> {
  const path = `${wishlistUrl(action.wishlistId)}/items/${encodeURIComponent(action.itemId)}`;
  const body = { expectedRevision: action.revision, expectedCatalogReview: action.catalogReview };
  const saved = await writeApiJson(
    path,
    action.kind === "existing"
      ? {
          method: "PATCH",
          writeToken: options.writeToken,
          ...(options.signal ? { signal: options.signal } : {}),
          body: { ...body, quantity: action.quantity },
        }
      : {
          method: "DELETE",
          writeToken: options.writeToken,
          ...(options.signal ? { signal: options.signal } : {}),
          body,
        },
  );
  const list = parseWire(wishlistResponseSchema, saved);
  notifyWishlistSaved();
  return list;
}
