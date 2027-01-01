import {
  canonicalNamedCollectionNameKey,
  formatBinderCoverImage,
  parseBinderCoverImage,
  type WishlistDocument,
  type WishlistItem,
  wishlistDocumentSchema,
  wishlistItemsMaximum,
  wishlistQuantityMaximum,
} from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { addHoldingToBinder } from "./named-collection-lot-transfer-store.js";
import { hasWishlistFacet } from "./wishlist-schema.js";

// The single-file store and the verified split store keep the same wishlist rows. The split store reaches this
// writer only through a sealed plan (`prepareWishlistUserWrite`), which registers the catalog identities first.

export class WishlistWriteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "WishlistWriteError";
  }
}

type Presentation = Pick<WishlistDocument, "name" | "accentColor" | "coverImage">;
type ItemChoice = Pick<WishlistItem, "quantity" | "printingId" | "finish">;
type OnList = { wishlistId: string; expectedRevision: number };
export type WishlistChange =
  | ({ type: "create"; wishlistId: string } & Presentation)
  | ({ type: "update" } & OnList & Partial<Presentation>)
  | ({ type: "delete" } & OnList)
  | ({ type: "add-item" } & OnList & ItemChoice & Pick<WishlistItem, "itemId" | "oracleId" | "name">)
  | ({ type: "edit-item"; itemId: string } & OnList & Partial<ItemChoice & Pick<WishlistItem, "note">>)
  | ({ type: "remove-item"; itemId: string } & OnList)
  | ({
      type: "got-item";
      itemId: string;
      quantity: number;
      printingId: string;
      finish: NonNullable<WishlistItem["finish"]>;
      binder: { collectionId: string; expectedActiveSnapshotId: string };
    } & OnList);

interface ListRow {
  id: string;
  name: string;
  accent_color: string | null;
  cover_printing_id: string | null;
  cover_face_index: number | null;
  cover_size: "small" | "normal" | null;
  revision: number;
  created_at: string;
  updated_at: string | null;
}
interface ItemRow {
  id: string;
  oracle_id: string;
  name: string;
  quantity: number;
  printing_id: string | null;
  finish: string | null;
  note: string;
  created_at: string;
  updated_at: string;
}

function documentOf({ sqlite }: DatabaseConnection, list: ListRow): WishlistDocument {
  const items = sqlite.prepare("SELECT * FROM wishlist_items WHERE wishlist_id=? ORDER BY name,id").all(list.id);
  return wishlistDocumentSchema.parse({
    wishlistId: list.id,
    name: list.name,
    accentColor: list.accent_color,
    coverImage:
      list.cover_printing_id === null
        ? null
        : formatBinderCoverImage({
            printingId: list.cover_printing_id,
            faceIndex: list.cover_face_index!,
            size: list.cover_size!,
          }),
    revision: list.revision,
    createdAt: list.created_at,
    updatedAt: list.updated_at,
    items: (items as ItemRow[]).map((row) => ({
      itemId: row.id,
      oracleId: row.oracle_id,
      name: row.name,
      quantity: row.quantity,
      printingId: row.printing_id,
      finish: row.finish,
      note: row.note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
  });
}

/** Every list with its entries, oldest list first. */
export function listWishlists(connection: DatabaseConnection): WishlistDocument[] {
  return connection.sqlite
    .transaction(() =>
      (connection.sqlite.prepare("SELECT * FROM wishlists ORDER BY created_at,id").all() as ListRow[]).map((list) =>
        documentOf(connection, list),
      ),
    )
    .deferred();
}
export function getWishlist(connection: DatabaseConnection, wishlistId: string): WishlistDocument | undefined {
  return connection.sqlite
    .transaction(() => {
      const list = connection.sqlite.prepare("SELECT * FROM wishlists WHERE id=?").get(wishlistId) as
        | ListRow
        | undefined;
      return list && documentOf(connection, list);
    })
    .deferred();
}

/** The list as the caller's screen showed it: a missing list is 404 and any other revision is 409. */
export function requireWishlist(
  connection: DatabaseConnection,
  { wishlistId, expectedRevision }: OnList,
): WishlistDocument {
  const list = getWishlist(connection, wishlistId);
  if (!list) throw new WishlistWriteError("Wishlist not found.", 404);
  if (list.revision !== expectedRevision)
    throw new WishlistWriteError("The wishlist changed after it was read. Reload it and try again.", 409);
  return list;
}
export function requireWishlistItem(list: WishlistDocument, itemId: string): WishlistItem {
  const item = list.items.find((candidate) => candidate.itemId === itemId);
  if (!item) throw new WishlistWriteError("Wishlist item not found.", 404);
  return item;
}

/**
 * One change, all or nothing. Every change to a list raises that list's revision by one. Returns the saved list,
 * or undefined once it is deleted.
 */
export function writeWishlist(
  connection: DatabaseConnection,
  change: WishlistChange,
  now: string,
): WishlistDocument | undefined {
  return connection.sqlite
    .transaction(() => {
      applyChange(connection, change, now);
      return getWishlist(connection, change.wishlistId);
    })
    .immediate();
}

function applyChange(connection: DatabaseConnection, change: WishlistChange, now: string): void {
  const { sqlite } = connection;
  if (change.type === "create") {
    savePresentation(connection, change.wishlistId, change, (columns) =>
      sqlite
        .prepare(
          `INSERT INTO wishlists(id,name,name_key,accent_color,cover_printing_id,cover_face_index,cover_size,revision,created_at)
           VALUES(@id,@name,@nameKey,@accentColor,@printingId,@faceIndex,@size,0,@now)`,
        )
        .run({ ...columns, id: change.wishlistId, now }),
    );
    return;
  }
  const list = requireWishlist(connection, change);
  if (change.type === "delete") {
    sqlite.prepare("DELETE FROM wishlists WHERE id=?").run(list.wishlistId);
    return;
  }
  if (change.type === "update")
    savePresentation(
      connection,
      list.wishlistId,
      {
        name: change.name ?? list.name,
        accentColor: change.accentColor === undefined ? list.accentColor : change.accentColor,
        coverImage: change.coverImage === undefined ? list.coverImage : change.coverImage,
      },
      (columns) =>
        sqlite
          .prepare(
            `UPDATE wishlists SET name=@name,name_key=@nameKey,accent_color=@accentColor,cover_printing_id=@printingId,
             cover_face_index=@faceIndex,cover_size=@size WHERE id=@id`,
          )
          .run({ ...columns, id: list.wishlistId }),
    );
  else if (change.type === "add-item") addItem(connection, list, change, now);
  else if (change.type === "edit-item") editItem(connection, list, change, now);
  else if (change.type === "got-item") gotItem(connection, list, change, now);
  else sqlite.prepare("DELETE FROM wishlist_items WHERE id=?").run(requireWishlistItem(list, change.itemId).itemId);
  sqlite.prepare("UPDATE wishlists SET revision=revision+1,updated_at=? WHERE id=?").run(now, list.wishlistId);
  if (change.type === "got-item" && (sqlite.pragma("foreign_key_check") as unknown[]).length > 0)
    throw new Error("Binder card transaction violated foreign keys.");
}

function gotItem(
  connection: DatabaseConnection,
  list: WishlistDocument,
  change: Extract<WishlistChange, { type: "got-item" }>,
  now: string,
): void {
  const item = requireWishlistItem(list, change.itemId);
  if (change.quantity > item.quantity)
    throw new WishlistWriteError(
      `This wishlist only wants ${item.quantity.toLocaleString("en-US")} of that card.`,
      400,
    );
  if (
    (item.printingId !== null && item.printingId !== change.printingId) ||
    (item.finish !== null && item.finish !== change.finish)
  )
    throw new WishlistWriteError("That is not the printing on the wishlist.", 400);
  addHoldingToBinder(
    connection,
    change.binder,
    {
      oracleId: item.oracleId,
      printingId: change.printingId,
      finish: change.finish,
      quantity: change.quantity,
    },
    now,
  );
  const remaining = item.quantity - change.quantity;
  if (remaining > 0)
    connection.sqlite
      .prepare("UPDATE wishlist_items SET quantity=?,updated_at=? WHERE id=?")
      .run(remaining, now, item.itemId);
  else connection.sqlite.prepare("DELETE FROM wishlist_items WHERE id=?").run(item.itemId);
}

function savePresentation(
  { sqlite }: DatabaseConnection,
  wishlistId: string,
  { name, accentColor, coverImage }: Presentation,
  save: (columns: Record<string, string | number | null>) => void,
): void {
  const nameKey = canonicalNamedCollectionNameKey(name);
  if (sqlite.prepare("SELECT 1 FROM wishlists WHERE name_key=? AND id<>?").get(nameKey, wishlistId))
    throw new WishlistWriteError("Another wishlist already uses that name.", 409);
  const cover = coverImage === null ? null : parseBinderCoverImage(coverImage);
  // Refused here with a plain reason, before the split store's foreign key fails.
  const images = hasWishlistFacet(sqlite) ? "catalog_image_identities" : "printing_images";
  if (
    coverImage !== null &&
    !(
      cover &&
      sqlite
        .prepare(`SELECT 1 FROM ${images} WHERE printing_id=? AND face_index=?`)
        .get(cover.printingId, cover.faceIndex)
    )
  )
    throw new WishlistWriteError("That cover image is not available on this store; choose another cover.", 400);
  save({
    name,
    nameKey,
    accentColor,
    printingId: cover?.printingId ?? null,
    faceIndex: cover?.faceIndex ?? null,
    size: cover?.size ?? null,
  });
}

const sameEntry = (item: WishlistItem, other: Pick<WishlistItem, "oracleId" | "printingId" | "finish">) =>
  item.oracleId === other.oracleId && item.printingId === other.printingId && item.finish === other.finish;

function addItem(
  { sqlite }: DatabaseConnection,
  list: WishlistDocument,
  change: Extract<WishlistChange, { type: "add-item" }>,
  now: string,
): void {
  const existing = list.items.find((item) => sameEntry(item, change));
  if (existing) {
    const quantity = existing.quantity + change.quantity;
    if (quantity > wishlistQuantityMaximum)
      throw new WishlistWriteError(
        `A wishlist entry holds at most ${wishlistQuantityMaximum.toLocaleString("en-US")} copies. This one already has ${existing.quantity.toLocaleString("en-US")}.`,
        400,
      );
    sqlite.prepare("UPDATE wishlist_items SET quantity=?,updated_at=? WHERE id=?").run(quantity, now, existing.itemId);
    return;
  }
  if (list.items.length >= wishlistItemsMaximum)
    throw new WishlistWriteError(
      `A wishlist holds at most ${wishlistItemsMaximum.toLocaleString("en-US")} entries.`,
      400,
    );
  sqlite
    .prepare(
      `INSERT INTO wishlist_items(id,wishlist_id,oracle_id,name,quantity,printing_id,finish,note,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,'',?,?)`,
    )
    .run(
      change.itemId,
      list.wishlistId,
      change.oracleId,
      change.name,
      change.quantity,
      change.printingId,
      change.finish,
      now,
      now,
    );
}

function editItem(
  { sqlite }: DatabaseConnection,
  list: WishlistDocument,
  change: Extract<WishlistChange, { type: "edit-item" }>,
  now: string,
): void {
  const next = editedWishlistItem(requireWishlistItem(list, change.itemId), change);
  // Refused rather than merged: a merge would drop one of the two notes.
  if (list.items.some((item) => item.itemId !== next.itemId && sameEntry(item, next)))
    throw new WishlistWriteError("This wishlist already has that card in that printing and finish.", 409);
  sqlite
    .prepare("UPDATE wishlist_items SET quantity=?,printing_id=?,finish=?,note=?,updated_at=? WHERE id=?")
    .run(next.quantity, next.printingId, next.finish, next.note, now, next.itemId);
}

export function editedWishlistItem(
  item: WishlistItem,
  change: Extract<WishlistChange, { type: "edit-item" }>,
): WishlistItem {
  return {
    ...item,
    quantity: change.quantity ?? item.quantity,
    printingId: change.printingId === undefined ? item.printingId : change.printingId,
    finish: change.finish === undefined ? item.finish : change.finish,
    note: change.note ?? item.note,
  };
}
